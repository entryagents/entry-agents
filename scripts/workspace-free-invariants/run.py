#!/usr/bin/env python3
"""Run the real chat workflow in 2,560 isolated workspace-free scenarios.

The existing chat fixture mocks the model, DB, Workflow SDK and provider. This
runner creates a short-lived copy with fail-on-call workspace guards, invokes
only the generated matrix to avoid changing ordinary suite expectations, then
deletes its own fixture. No API credentials or external effects are required.
Use from repository root after normal dependencies are installed:
  python3 scripts/workspace-free-invariants/run.py

The template anchors deliberately fail on fixture drift; update the guards and
their assertions together when mocks or workspace boundaries change.
"""
from pathlib import Path
from argparse import ArgumentParser
import subprocess
parser=ArgumentParser()
parser.add_argument("--checkout", type=Path, default=Path(__file__).resolve().parents[2])
parser.add_argument("--bun", default="bun", help="Optional path to the Bun executable")
args=parser.parse_args()
here=Path(__file__).resolve().parent
checkout=args.checkout.resolve()
source=checkout/"apps/web/app/workflows/chat.test.ts"
src=source.read_text()
guards=(here/"generated-lazy-guards.txt").read_text()
block=(here/"generated-lazy-workflow-block.txt").read_text()
# The writer fixture can already mock passive connect. Replace that later
# mock too; otherwise it would shadow our fail-on-call counter.
assert src.count("connectSandbox: syntheticConnect,") == 1, "Review provider mock wiring before regenerating"
if 'connectSandbox: syntheticConnect,' in src:
    src=src.replace('connectSandbox: syntheticConnect,','connectSandbox: generatedProviderCalls,',1)
    block=block.replace('expect(generatedProviderCalls).not.toHaveBeenCalled();','expect(generatedProviderCalls).not.toHaveBeenCalled();\n      expect(syntheticConnect).not.toHaveBeenCalled();',1)
needle='const realAiModule = await import("ai");'
assert src.count(needle)==1
src=src.replace(needle,guards+'\n'+needle,1)
needle='const realChatSandboxRuntime = await import("./chat-sandbox-runtime");'
assert src.count(needle)==1
src=src.replace(needle,needle+'\nconst generatedImagePlanCalls = mock(realChatSandboxRuntime.planWorkspaceImageReferences);\n',1)
needle='  ...realChatSandboxRuntime,\n  resolveChatSandboxRuntime:'
assert src.count(needle)==1
src=src.replace(needle,'''  ...realChatSandboxRuntime,
  planWorkspaceImageReferences: generatedImagePlanCalls,
  materializeWorkspaceImagesForChat: generatedImageStageCalls,
  resolveChatSandboxRuntime:''',1)
marker='\n});\n\n// ── Subagent billing references'
assert src.count(marker)==1
src=src.replace(marker,'\n'+block+marker,1)
dest=source.with_name("chat-generated-invariants.test.ts")
# Refuse to overwrite a pre-existing file; cleanup only our own generated fixture.
with dest.open("x", encoding="utf-8") as output:
    output.write(src)
try:
    raise SystemExit(subprocess.run(
        [args.bun, "test", str(dest.relative_to(checkout / "apps/web")),
         "-t", "generated workspace-free invariant"],
        cwd=checkout / "apps/web",
        check=False,
    ).returncode)
finally:
    dest.unlink()
