import {
  requireAuthenticatedUser,
  requireOwnedSessionChat,
} from "@/app/api/sessions/_lib/session-context";
import { getOwnedSettledImageArtifact } from "@/lib/media/image-dispatch-store";
import { readImageArtifact } from "@/lib/media/image-artifacts";

export const dynamic = "force-dynamic";

const notFound = () =>
  new Response(null, {
    status: 404,
    headers: { "Cache-Control": "private, no-store" },
  });

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const auth = await requireAuthenticatedUser();
  if (!auth.ok) return notFound();
  const { id } = await context.params;
  // A share page, admin role or knowledge of an operation ID is not
  // authority to open another customer's image.
  try {
    const artifact = await getOwnedSettledImageArtifact(auth.userId, id);
    if (!artifact) return notFound();
    const owned = await requireOwnedSessionChat({
      userId: auth.userId,
      sessionId: artifact.sessionId,
      chatId: artifact.chatId,
    });
    if (!owned.ok || owned.sessionRecord.userId !== auth.userId)
      return notFound();
    const bytes = await readImageArtifact(
      { userId: auth.userId, operationId: id },
      artifact.pointer,
    );
    if (!bytes) return notFound();
    // Stream bounded verified bytes, rather than the platform's buffered JSON payload.
    let offset = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= bytes.length) {
          controller.close();
          return;
        }
        const end = Math.min(bytes.length, offset + 64 * 1024);
        controller.enqueue(new Uint8Array(bytes.subarray(offset, end)));
        offset = end;
      },
    });
    return new Response(body, {
      headers: {
        "Content-Type": "image/png",
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": 'inline; filename="generated-image.png"',
      },
    });
  } catch {
    return notFound();
  }
}
