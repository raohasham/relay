import { useState } from "react";
import { Ban, Check, Clock3, LoaderCircle, RotateCcw, X } from "lucide-react";
import { date, api, duration, refresh, useData, type Detail } from "./data";
import { Badge, CopyID, Flow, Modal, Notice } from "./ui";

export function RunDetail({
  id,
  close,
  writable,
}: {
  id: string;
  close: () => void;
  writable: boolean;
}) {
  const { data: run, error } = useData<Detail>("runs/" + id, 2000);
  const [tab, setTab] = useState("Steps");
  const [busy, setBusy] = useState(false),
    [failure, setFailure] = useState("");
  async function act(action: string) {
    if (
      action === "cancel" &&
      !confirm("Cancel this run? In-flight external actions may still finish.")
    )
      return;
    setBusy(true);
    setFailure("");
    try {
      await api("runs/" + id + "/" + action, {});
      refresh();
    } catch (e) {
      setFailure((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title="Run details" drawer close={close}>
      <div className="content">
        <Notice error={error || failure} />
        {run && (
          <>
            <div className="between">
              <Flow name={run.workflow} />
              <Badge value={run.status} />
            </div>
            <CopyID id={id} full />
            {run.archivedAt && (
              <p className="teal">Archived {date(run.archivedAt)}</p>
            )}
            <dl className="facts">
              <div>
                <dt>Created</dt>
                <dd>{date(run.createdAt)}</dd>
              </div>
              <div>
                <dt>Attempt</dt>
                <dd>
                  {run.attempt} of {run.maxAttempts}
                </dd>
              </div>
              <div>
                <dt>Worker</dt>
                <dd>{run.worker || "Unassigned"}</dd>
              </div>
              <div>
                <dt>
                  {run.finishedAt
                    ? "Finished"
                    : run.status === "running"
                      ? "Started"
                      : "Available"}
                </dt>
                <dd>
                  {date(
                    run.finishedAt ??
                      (run.status === "running"
                        ? run.startedAt!
                        : run.availableAt),
                  )}
                </dd>
              </div>
            </dl>
            {run.error && <Notice error={run.error} />}
            <div className="tabs">
              {["Steps", "Events", "Input", "Output"].map((x) => (
                <button
                  key={x}
                  className={tab === x ? "chosen" : ""}
                  onClick={() => setTab(x)}
                >
                  {x}
                </button>
              ))}
            </div>
            {tab === "Steps" && (
              <div className="steps">
                {!run.steps.length && <p>No steps recorded yet.</p>}
                {run.steps.map((s) => (
                  <div className="step" key={s.position}>
                    <div
                      className={
                        "node " +
                        (s.status === "completed"
                          ? "teal"
                          : s.status === "failed"
                            ? "red"
                            : s.status === "running"
                              ? "blue"
                              : "purple")
                      }
                    >
                      {s.status === "completed" ? (
                        <Check />
                      ) : s.status === "failed" || s.status === "canceled" ? (
                        <X />
                      ) : s.kind === "sleep" ? (
                        <Clock3 />
                      ) : (
                        <LoaderCircle className="rotate" />
                      )}
                    </div>
                    <div className="card">
                      <div className="between">
                        <b>
                          {s.kind === "run"
                            ? s.name
                            : "Sleep for " + duration(s.durationMs!)}
                        </b>
                        <Badge value={s.status} />
                      </div>
                      <small>
                        {date(s.startedAt)}
                        {s.finishedAt &&
                          " · " +
                            duration(
                              Date.parse(s.finishedAt) -
                                Date.parse(s.startedAt),
                            )}
                      </small>
                      {s.output !== null && (
                        <details>
                          <summary>Result</summary>
                          <pre>{JSON.stringify(s.output, null, 2)}</pre>
                        </details>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
            {tab === "Events" && (
              <div>
                {run.events?.map((e, i) => (
                  <div className="event" key={i}>
                    <small>{date(e.createdAt)}</small>
                    <b>{e.kind}</b> {e.message}
                  </div>
                ))}
              </div>
            )}
            {(tab === "Input" || tab === "Output") && (
              <pre>
                {JSON.stringify(
                  tab === "Input" ? run.input : run.output,
                  null,
                  2,
                )}
              </pre>
            )}
            {!writable ? null : run.status === "dead" ? (
              <button
                disabled={busy}
                className="btn primary"
                onClick={() => act("redrive")}
              >
                <RotateCcw size={15} />
                Redrive run
              </button>
            ) : (
              !run.finishedAt && (
                <button
                  disabled={busy}
                  className="btn danger"
                  onClick={() => act("cancel")}
                >
                  <Ban size={15} />
                  Cancel run
                </button>
              )
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
