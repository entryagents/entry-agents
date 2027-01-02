"""Render a fixed, secret-free Node launcher for an exact sealed Entry release.

Rendering accepts only a full release SHA and unprivileged loopback port. The
result reads the separately owner-enrolled protected runtime files at runtime;
the generator never reads them or embeds their values.
"""
from __future__ import annotations
import argparse
import re

TEMPLATE = r'''// Owner-enrolled Entry same-host candidate launcher. No embedded credentials.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { parseEnv } from "node:util";
import { pathToFileURL } from "node:url";

const SHA = "__SHA__";
const PORT = "__PORT__";
const APP = "/etc/entry-release-v2/runtime/__SHA__/app-runtime.json";
const WORLD = "/etc/entry-release-v2/runtime/__SHA__/workflow.env";
const HOSTING = "/etc/entry-release-v2/runtime/__SHA__/hosting.json";
const INGRESS = "/etc/entry-app/ingress.json";
const ROOT = "/opt/entry-app/releases/manual-__SHA__";
const CWD = ROOT + "/apps/web";
const NODE = "/opt/entry-node-24.24.0/bin/node";
const ORIGIN = "https://entry-agents.dev";
const WORLD_KEYS = [
  "WORKFLOW_POSTGRES_URL", "WORKFLOW_POSTGRES_ENCRYPTION_KEYS",
  "WORKFLOW_POSTGRES_JOB_PREFIX", "WORKFLOW_POSTGRES_MAX_POOL_SIZE",
  "WORKFLOW_POSTGRES_WORKER_CONCURRENCY",
];
const HOSTING_KEYS = ["ENTRY_HOSTING_BOXD_MACHINE_ID", "ENTRY_BOXD_BILLING_ORG_ID"];
const INGRESS_KEYS = ["ENTRY_INGRESS_POSTGRES_URL", "ENTRY_INGRESS_SCOPE_SECRET"];
const OVERRIDES = {
  PATH: "/opt/entry-node-24.24.0/bin:/usr/bin:/bin",
  LANG: "C.UTF-8", NODE_ENV: "production",
  ENTRY_SELF_HOST_RELEASE_SHA: SHA,
  NEXT_DEPLOYMENT_ID: "entry-" + SHA,
  ENTRY_WORKFLOW_BACKEND: "postgres",
  WORKFLOW_TARGET_WORLD: "@workflow/world-postgres",
  WORKFLOW_POSTGRES_DEPLOYMENT_ID: "entry-" + SHA,
  WORKFLOW_LOCAL_BASE_URL: "http://127.0.0.1:" + PORT,
  PORT, ENTRY_BOT_PROTECTION: "selfhost-rate",
  NEXT_PUBLIC_ENTRY_BOT_PROTECTION: "selfhost-rate",
  NEXT_TELEMETRY_DISABLED: "1",
};
const stale = key => Object.hasOwn(OVERRIDES,key) || /^VERCEL(?:_|$)/.test(key) &&
  key !== "VERCEL_APP_CLIENT_SECRET" ||
  /^(?:NEXT_PUBLIC_)?TURNSTILE(?:_|$)|^ENTRY_TURNSTILE(?:_|$)/.test(key) ||
  /^ENTRY_INGRESS_(?:POSTGRES_URL|SCOPE_SECRET)$/.test(key) ||
  HOSTING_KEYS.includes(key) || key === "WORKFLOW_POSTGRES_SKIP_WORKERS";
const forbidden = key => /^(?:LD_|DYLD_|PYTHON|BASH_ENV$|ENV$|NODE_OPTIONS$|NODE_PATH$|NODE_EXTRA_CA_CERTS$|NODE_TLS_REJECT_UNAUTHORIZED$|SSL_CERT_FILE$|SSL_CERT_DIR$|CURL_CA_BUNDLE$|HTTPS?_PROXY$|ALL_PROXY$|NO_PROXY$|HOME$|SHELL$|IFS$|PG[A-Z0-9_]+$)/.test(key)
  || /^WORKFLOW_POSTGRES_/.test(key) || /^WORKFLOW_TARGET_WORLD$/.test(key)
  || /^WORKFLOW_LOCAL_BASE_URL$/.test(key);
const fail = () => { throw new Error("Entry candidate configuration invalid"); };

function protectedRead(file) {
  for (let dir = path.dirname(file);; dir = path.dirname(dir)) {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.uid !== 0 || (st.mode & 0o022)) fail();
    if (dir === "/") break;
  }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const first = fs.fstatSync(fd);
    if (!first.isFile() || first.uid !== 0 || first.gid !== process.getgid()
        || ![0o440,0o640].includes(first.mode & 0o777) || first.nlink !== 1
        || first.size <= 0 || first.size > 1024*1024) fail();
    const raw = fs.readFileSync(fd);
    const after = fs.fstatSync(fd);
    if (raw.length !== first.size || first.size !== after.size ||
        first.ino !== after.ino || first.dev !== after.dev ||
        first.mtimeMs !== after.mtimeMs || first.ctimeMs !== after.ctimeMs) fail();
    return new TextDecoder("utf-8", {fatal:true}).decode(raw);
  } finally { fs.closeSync(fd); }
}

// Strict shallow JSON record: detect duplicate decoded keys before merging.
// JSON values must be strings. Never include content in error output.
function strictRecord(raw) {
  const s = typeof raw === "string" ? raw : fail();
  let i = 0;
  const out = Object.create(null);
  const ws = () => { while (i < s.length && /[ \t\r\n]/.test(s[i])) i++; };
  const expect = c => { ws(); if (s[i] !== c) fail(); i++; };
  const string = () => {
    ws();
    const token = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
    token.lastIndex = i; const m = token.exec(s); if (!m) fail();
    i = token.lastIndex;
    return JSON.parse(m[0]);
  };
  expect("{"); ws();
  if (s[i] !== "}") {
    for (;;) {
      const key = string(); expect(":"); const value = string();
      if (!/^[A-Z][A-Z0-9_]{0,127}$/.test(key) || Object.hasOwn(out,key)
          || /[\u0000]/.test(value)) fail();
      out[key] = value; ws();
      if (s[i] === "}") break;
      expect(",");
    }
  }
  expect("}"); ws(); if (i !== s.length) fail();
  return out;
}
function exactKeys(record, keys) {
  if (Object.keys(record).length !== keys.length ||
      !keys.every(k=>typeof record[k]==="string" && record[k].length>0)) fail();
}
function worldRecord(raw) {
  const seen = new Set();
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const m = /^([A-Z][A-Z0-9_]*)=/.exec(line);
    if (!m || !WORLD_KEYS.includes(m[1]) || seen.has(m[1])) fail();
    seen.add(m[1]);
  }
  const result = parseEnv(raw);
  exactKeys(result,WORLD_KEYS);
  if (Object.values(result).some(v=>/[\u0000\r\n]/.test(v))) fail();
  return result;
}
function postgres(raw, local=false) {
  if (typeof raw !== "string" || /[\s\\]|%(?![0-9a-f]{2})/i.test(raw)) fail();
  const u = new URL(raw);
  if (!["postgres:","postgresql:"].includes(u.protocol) || !u.username || !u.password ||
      !/^[a-z0-9.-]+$/i.test(u.hostname) || !u.pathname.startsWith("/") || u.pathname.length<2 ||
      u.hash || (u.port && (Number(u.port)<1 || Number(u.port)>65535))) fail();
  const keys = [...u.searchParams.keys()];
  if (new Set(keys).size!==keys.length || keys.some(k=>!["sslmode","channel_binding"].includes(k))) fail();
  if (local && (u.hostname!=="127.0.0.1" || !u.port || u.search || raw.includes("?"))) fail();
  return u;
}
function endpoint(u) { return u.hostname.toLowerCase().replace(/\.$/,"")+":"+(u.port||"5432"); }

export function buildEnvironment(read=protectedRead) {
  const app = strictRecord(read(APP));
  const world = worldRecord(read(WORLD));
  const hosting = strictRecord(read(HOSTING));
  const ingress = strictRecord(read(INGRESS));
  exactKeys(hosting,HOSTING_KEYS);
  // Historical ingress file may carry old mode/public labels. Only its exact
  // dedicated DB connection and scope key are passed; never its other keys.
  if (!INGRESS_KEYS.every(k=>typeof ingress[k]==="string" && ingress[k].length)) fail();
  for (const key of HOSTING_KEYS)
    if (!/^[A-Za-z0-9._:-]{1,256}$/.test(hosting[key])) fail();
  const env = Object.create(null);
  for (const [key,value] of Object.entries(app)) {
    if (stale(key)) continue;
    if (forbidden(key)) fail();
    env[key]=value;
  }
  for (const key of ["DATABASE_URL","DATABASE_URL_UNPOOLED","POSTGRES_URL"])
    if (typeof env[key]!=="string" || !env[key]) fail();
  const db = postgres(env.POSTGRES_URL);
  for (const key of ["DATABASE_URL","DATABASE_URL_UNPOOLED"]) {
    const other=postgres(env[key]);
    // Direct and pooled endpoint names can differ, but all aliases must
    // identify the same login and database. Role backend verifies exact host
    // enrollment and distinct candidate role while holding its real fence.
    if (other.username!==db.username || other.pathname!==db.pathname) fail();
  }
  const w=postgres(world.WORKFLOW_POSTGRES_URL,true);
  if (endpoint(db)===endpoint(w)) fail();
  const ingressDb=postgres(ingress.ENTRY_INGRESS_POSTGRES_URL,true);
  if (ingressDb.username!=="entry_ingress" || ingressDb.pathname!=="/entry_ingress" ||
      !/^[a-fA-F0-9]{64}$/.test(ingress.ENTRY_INGRESS_SCOPE_SECRET)) fail();
  if (endpoint(ingressDb)===endpoint(w) && ingressDb.pathname===w.pathname) fail();
  if (![ORIGIN,ORIGIN+"/"].includes(env.BETTER_AUTH_URL) ||
      env.NEXT_PUBLIC_APP_URL!==ORIGIN || env.NEXT_PUBLIC_SITE_URL!==ORIGIN) fail();
  Object.assign(env,world,hosting,OVERRIDES);
  for(const key of INGRESS_KEYS) env[key]=ingress[key];
  return env;
}
function verifyRelease() {
  const read = file => {
    // Staged release root and files are root-sealed; read exact marker/build
    // identity before importing or executing any candidate application code.
    const fd = fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
    try {
      const st=fs.fstatSync(fd);
      if(!st.isFile() || st.uid!==0 || (st.mode&0o022) || st.size<1 || st.size>8*1024*1024) fail();
      return fs.readFileSync(fd,"utf8");
    } finally {fs.closeSync(fd);}
  };
  if (![SHA,SHA+"\n"].includes(read(ROOT+"/RELEASE_SHA"))) fail();
  if (read(CWD+"/.next/BUILD_ID").trim()!=="entry-"+SHA) fail();
  const manifest=JSON.parse(read(CWD+"/.next/required-server-files.json"));
  if(manifest?.config?.deploymentId!=="entry-"+SHA) fail();
}
async function main() {
  if (process.getuid()===0 || process.execPath!==NODE) fail();
  verifyRelease();
  const env=buildEnvironment();
  const validator=await import(pathToFileURL(CWD+"/lib/workflow-postgres-startup.ts").href);
  if (validator.shouldStartPostgresWorkflowWorker(env)!==true) fail();
  const ingressValidator=await import(pathToFileURL(CWD+"/lib/bot-protection/ingress-config.ts").href);
  if (!ingressValidator.resolveIngressConfig(env)) fail();
  const next=fs.realpathSync(CWD+"/node_modules/next/dist/bin/next");
  if (!next.startsWith(ROOT+"/")) fail();
  const child=spawn(NODE,[next,"start","-H","127.0.0.1","-p",PORT],
                    {cwd:CWD,env,stdio:"inherit",shell:false});
  for(const sig of ["SIGTERM","SIGINT"]) process.on(sig,()=>child.kill(sig));
  child.on("error",()=>{console.error("Entry candidate launch failed");process.exitCode=1;});
  child.on("exit",(code,signal)=>{process.exitCode=code??(signal?1:0);});
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)
  main().catch(()=>{console.error("Entry candidate launch refused");process.exitCode=1;});
'''


def wrapper_source(sha: str, port: int) -> bytes:
    if (type(sha) is not str or not re.fullmatch(r"[0-9a-f]{40}",sha)
            or sha=="0"*40 or type(port) is not int or not 1024<=port<=65535):
        raise ValueError("invalid release identity")
    return TEMPLATE.replace("__SHA__",sha).replace("__PORT__",str(port)).encode()


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sha",required=True)
    parser.add_argument("--port",required=True,type=int)
    args=parser.parse_args()
    import sys
    sys.stdout.buffer.write(wrapper_source(args.sha,args.port))


if __name__=="__main__":
    main()
