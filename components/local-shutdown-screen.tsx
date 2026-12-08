"use client";
import { LoaderCircle, Power, RefreshCw } from "lucide-react";
import { BrandMark } from "./brand-mark";

export type ShutdownState = {
  phase: "idle" | "stopping" | "stopped" | "restarted" | "error";
  accepted: boolean;
  error?: string;
};

export function LocalShutdownScreen({ state, onRetry, onReturn }: {
  state: ShutdownState; onRetry: () => void; onReturn: () => void;
}) {
  const stopping = state.phase === "stopping";
  const failed = state.phase === "error";
  const restarted = state.phase === "restarted";
  return <main className="shutdown-page">
    <div className="shutdown-brand"><BrandMark/></div>
    <section className="shutdown-card" aria-busy={stopping}>
      <div className="shutdown-symbol">{stopping ? <LoaderCircle className="spin" size={28}/> : <Power size={28}/>}</div>
      <span className="eyebrow">LOCAL SERVER</span>
      <div role={failed ? "alert" : "status"} aria-live="polite">
        <h1>{stopping ? "Shutting down…" : failed ? "Shutdown needs a check." : restarted ? "A new local session is running." : "Local server is no longer reachable."}</h1>
        <p>{stopping ? "Finishing the current request and saving local records. This can take up to 35 seconds." : failed ? state.error : restarted ? "The previous session has ended. Reload to use the newly started app." : "The shutdown request was accepted and the local server is no longer reachable. You can close this tab."}</p>
      </div>
      <div className="shutdown-details">
        <p>Saved baskets and order history stay in your app folder.</p>
        <p>Orders already sent to Robinhood are unaffected. Check Robinhood Activity for their latest status.</p>
      </div>
      {!stopping && <>
        {!restarted && <p className="shutdown-restart">To start again, double-click <strong>start-windows.cmd</strong> in the extracted folder. On macOS/Linux, run <strong>sh run-local.sh</strong>.</p>}
        <div className="shutdown-actions">
          {failed ? <><button className="button button-primary" onClick={onRetry}><RefreshCw size={16}/>{state.accepted ? "Check again" : "Retry shutdown"}</button>{!state.accepted && <button className="button button-white" onClick={onReturn}>Return to app</button>}</> : <button className="button button-primary" onClick={() => window.location.reload()}><RefreshCw size={16}/>{restarted ? "Reload app" : "Reload after restarting"}</button>}
        </div>
      </>}
    </section>
  </main>;
}
