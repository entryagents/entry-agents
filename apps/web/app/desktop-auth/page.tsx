import { redirect } from "next/navigation";
import { signDesktopToken } from "@/lib/auth/desktop-token";
import { getServerSession } from "@/lib/session/get-server-session";

interface DesktopAuthPageProps {
  searchParams: Promise<{ port?: string; state?: string }>;
}

export default async function DesktopAuthPage({
  searchParams,
}: DesktopAuthPageProps) {
  const { port: rawPort, state } = await searchParams;
  const port = Number(rawPort);
  const validPort = Number.isInteger(port) && port >= 1024 && port <= 65535;
  const validState =
    typeof state === "string" && /^[a-zA-Z0-9_-]{8,128}$/.test(state);

  if (!validPort || !validState) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-[#0e0f11] p-6 text-[#f3f4f6]">
        <div className="max-w-sm rounded-xl border border-white/10 bg-[#141619] p-6 text-sm">
          <h1 className="mb-2 font-medium">Invalid desktop sign-in request</h1>
          <p className="text-[#a1a8b3]">
            Start sign-in from the Entry Desktop app and try again.
          </p>
        </div>
      </main>
    );
  }

  const session = await getServerSession();
  if (!session?.user?.id || !session.user.email) {
    const returnTo = `/desktop-auth?port=${port}&state=${encodeURIComponent(state)}`;
    redirect(`/?redirect=${encodeURIComponent(returnTo)}`);
  }

  const token = signDesktopToken({
    id: session.user.id,
    email: session.user.email,
    name: session.user.name,
  });

  const callbackUrl = `http://127.0.0.1:${port}/callback?token=${encodeURIComponent(token)}&state=${encodeURIComponent(state)}`;
  redirect(callbackUrl);
}
