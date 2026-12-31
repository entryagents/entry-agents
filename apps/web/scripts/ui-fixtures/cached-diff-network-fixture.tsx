import { createRoot } from "react-dom/client";
import { SWRConfig } from "swr";
import { useState } from "react";
import { useSessionDiff } from "@/hooks/use-session-diff";

function Fixture() {
  const [connected, setConnected] = useState(false);
  const state = useSessionDiff("fixture", connected);
  return (
    <main>
      <output id="status">
        {state.isLoading
          ? "loading"
          : (state.error ?? (state.diff ? "diff ready" : "empty"))}
      </output>
      <button type="button" onClick={() => setConnected(true)}>
        Connect workspace
      </button>
    </main>
  );
}

// Shorten the retry clock for deterministic browser regression runs without
// replacing the actual SWR retry algorithm or fetcher.
createRoot(document.querySelector("#root")!).render(
  <SWRConfig value={{ provider: () => new Map(), errorRetryInterval: 600 }}>
    <Fixture />
  </SWRConfig>,
);
