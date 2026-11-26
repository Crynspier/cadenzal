import { runFullParityMirAnalysis, type MirCoreInput } from "./mirCore";

export interface MirWorkerRequest {
  id: number;
  payload: MirCoreInput;
}

export type MirWorkerResponse =
  | { id: number; type: "progress"; pct: number; message: string }
  | { id: number; type: "done"; analysis: ReturnType<typeof runFullParityMirAnalysis> }
  | { id: number; type: "error"; message: string };

self.onmessage = (event: MessageEvent<MirWorkerRequest>) => {
  const { id, payload } = event.data;
  try {
    const analysis = runFullParityMirAnalysis(payload, (pct, message) => {
      const msg: MirWorkerResponse = { id, type: "progress", pct, message };
      self.postMessage(msg);
    });
    const done: MirWorkerResponse = { id, type: "done", analysis };
    self.postMessage(done);
  } catch (err) {
    const fail: MirWorkerResponse = {
      id,
      type: "error",
      message: err instanceof Error ? err.message : "Browser MIR analysis failed",
    };
    self.postMessage(fail);
  }
};
