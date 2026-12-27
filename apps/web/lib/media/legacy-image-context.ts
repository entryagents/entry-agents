import "server-only";
import type { GenerateImageToolContext } from "@entry-agents/agent";
import { generateImageAsset } from "./generate-image";
import { readPreferredImageModelId } from "./image-model-policy-store";

/** Old explicitly configured legacy image service is preserved for users
 * without a personal gateway preference. A saved gateway selection is
 * never authorization for a different legacy provider or quality.
 */
export function legacyImageContext(userId: string): GenerateImageToolContext {
  return {
    generate: async (params) => {
      // Fail closed if stored preference cannot be read. No quiet paid switch.
      const preferred = await readPreferredImageModelId(userId);
      if (preferred !== null || params.quality !== undefined)
        throw new Error("image_unavailable");
      return generateImageAsset(params);
    },
  };
}
