import { useId, useRef, useState } from "react";
import reasons from "../server/report-reasons.json";

export default function ReportMaterial({ materialId, token, blocked, requestApi }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState(null);
  const sending = useRef(false);
  const button = useRef(null);
  const panelId = useId();

  async function submit(event) {
    event.preventDefault();
    if (sending.current || !token || blocked) return;
    const reason = new FormData(event.currentTarget).get("reason");
    sending.current = true;
    setBusy(true);
    setFeedback(null);
    try {
      await requestApi(`/api/materials/${materialId}/reports`, { token, body: { reason } });
      setFeedback({ done: true, message: "Жалоба отправлена." });
    } catch (error) {
      setFeedback({ done: error.code === "REPORT_EXISTS", message: error.message });
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="material-report">
      <button ref={button} className="secondary-button" type="button" aria-expanded={open} aria-controls={panelId}
        disabled={busy} onClick={() => setOpen(!open)}>Пожаловаться</button>
      <div id={panelId} hidden={!open}>
        {feedback && <p role={feedback.done ? "status" : "alert"}>{feedback.message}</p>}
        {!feedback?.done && (blocked ? <p>Жалобы недоступны для заблокированного пользователя.</p>
          : !token ? <p>Чтобы отправить жалобу, откройте витрину через ВКонтакте.</p> : (
            <form className="material-form admin-form" onSubmit={submit}>
              <fieldset disabled={busy}>
                <label>
                  Причина жалобы
                  <select name="reason" defaultValue="" required>
                    <option value="" disabled>Выберите причину</option>
                    {Object.entries(reasons).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
                  </select>
                </label>
                <div className="admin-actions">
                  <button className="primary-button" type="submit">{busy ? "Отправляем…" : "Отправить жалобу"}</button>
                  <button className="secondary-button" type="button" onClick={() => {
                    setOpen(false);
                    button.current?.focus();
                  }}>Отмена</button>
                </div>
              </fieldset>
            </form>
          ))}
      </div>
    </div>
  );
}
