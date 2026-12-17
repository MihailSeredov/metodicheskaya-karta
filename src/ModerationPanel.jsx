import { useEffect, useRef, useState } from "react";
import reasons from "../server/report-reasons.json";
import LoadingStatus from "./LoadingStatus.jsx";
import { vkAwayUrl } from "./vk-away.js";

const statusLabels = { pending: "Ожидает рассмотрения", dismissed: "Отклонена", removed: "Материал удалён" };
const dateFormat = new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeStyle: "short" });

export default function ModerationPanel({ token, requestApi, onAccessLost, onCatalogChange }) {
  const [queue, setQueue] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [revision, setRevision] = useState(0);
  const [pendingAction, setPendingAction] = useState(null);
  const [feedback, setFeedback] = useState(null);
  const [busy, setBusy] = useState(false);
  const [vkId, setVkId] = useState("");
  const running = useRef(false);
  const confirmationRef = useRef(null);

  useEffect(() => {
    if (pendingAction) confirmationRef.current?.focus();
  }, [pendingAction]);

  useEffect(() => {
    const controller = new AbortController();
    requestApi("/api/moderation/reports", { token, signal: controller.signal }).then((result) => {
      if (!controller.signal.aborted) {
        setQueue(result);
        setLoadError("");
      }
    }).catch((error) => {
      if (controller.signal.aborted) return;
      if (error.status === 401 || error.code === "ADMIN_REQUIRED") onAccessLost(error.status);
      else setLoadError(error.message);
    });
    return () => controller.abort();
  }, [token, requestApi, onAccessLost, revision]);

  async function run(action, success) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setFeedback(null);
    try {
      const data = await action();
      success(data);
    } catch (error) {
      if (error.status === 401 || error.code === "ADMIN_REQUIRED" || error.code === "USER_BLOCKED") {
        onAccessLost(error.status);
      } else {
        setFeedback({ error: true, message: error.message });
        if (error.status === 409) setRevision((value) => value + 1);
      }
    } finally {
      running.current = false;
      setBusy(false);
      setPendingAction(null);
    }
  }

  function resolve(report, action) {
    run(() => requestApi(`/api/moderation/reports/${report.id}/${action}`, { token, method: "POST" }), ({ materialId }) => {
      if (materialId) onCatalogChange("materials", "delete", { id: materialId });
      setFeedback({ message: materialId ? "Материал удалён." : "Жалоба отклонена." });
      setRevision((value) => value + 1);
    });
  }

  function changeBlock(id, action) {
    run(() => requestApi(`/api/moderation/blocks/${id}/${action}`, { token, method: "PUT" }), ({ blocked }) => {
      setFeedback({ message: blocked ? `VK ID ${id} заблокирован.` : `VK ID ${id} разблокирован.` });
    });
  }

  return (
    <section aria-label="Жалобы и блокировки" className="moderation-panel">
      <h2>Жалобы</h2>
      {feedback && <p role={feedback.error ? "alert" : "status"}>{feedback.message}</p>}
      {loadError && <p role="alert">{loadError}</p>}
      {!queue && !loadError && <LoadingStatus>Загружаем жалобы…</LoadingStatus>}
      <button className="secondary-button" type="button" disabled={busy} onClick={() => setRevision((value) => value + 1)}>Обновить список</button>
      {pendingAction && (
        <div className="material-form admin-form" tabIndex={-1} ref={confirmationRef}>
          <p>{pendingAction.message}</p>
          <div className="admin-actions">
            <button type="button" className="primary-button" disabled={busy} onClick={pendingAction.confirm}>Подтвердить</button>
            <button type="button" className="secondary-button" disabled={busy} onClick={() => setPendingAction(null)}>Отмена</button>
          </div>
        </div>
      )}
      {queue && (
        <>
          {!queue.pending.length && <p>Новых жалоб нет.</p>}
          {queue.pending.length === 100 && <p>Показаны первые 100 ожидающих жалоб. Следующие появятся по мере рассмотрения.</p>}
          <ul className="admin-list">
            {[...queue.pending, ...queue.resolved].map((report) => (
              <li className="material-item admin-row" key={report.id}>
                <div>
                  <strong>Материал № {report.materialId} · {report.title}</strong>
                  {report.city ? (
                    <>
                      <p>{report.city} · Автор: {report.materialAuthor}</p>
                      {report.materialCreatedAt && <p>Добавлен <time dateTime={report.materialCreatedAt}>
                        {dateFormat.format(new Date(report.materialCreatedAt))}
                      </time></p>}
                      {vkAwayUrl(report.materialUrl) && <a href={vkAwayUrl(report.materialUrl)} target="_blank" rel="noopener noreferrer">
                        Открыть публикацию ↗
                      </a>}
                    </>
                  ) : <p>Публикация удалена. Сохранена история жалобы.</p>}
                  <p>{reasons[report.reason]} · {statusLabels[report.status]}</p>
                  <p><time dateTime={report.createdAt}>{dateFormat.format(new Date(report.createdAt))}</time> · VK ID автора {report.authorId}</p>
                </div>
                {report.status === "pending" && (
                  <div className="admin-actions">
                    <button className="secondary-button" type="button" disabled={busy} onClick={() => resolve(report, "dismiss")}>Отклонить</button>
                    <button className="secondary-button" type="button" disabled={busy} onClick={() => setPendingAction({
                      message: `Удалить материал «${report.title}»?`,
                      confirm: () => resolve(report, "remove"),
                    })}>Удалить материал</button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      <h2>Блокировка пользователя</h2>
      <form className="material-form admin-form" onSubmit={(event) => {
        event.preventDefault();
        const action = event.nativeEvent.submitter?.value;
        if (!action) return;
        if (action === "check") {
          run(() => requestApi(`/api/moderation/blocks/${vkId}`, { token }), ({ blocked }) => {
            setFeedback({ message: blocked ? `VK ID ${vkId} заблокирован.` : `У VK ID ${vkId} нет блокировки.` });
          });
        } else {
          setPendingAction({
            message: `${action === "block" ? "Заблокировать" : "Разблокировать"} пользователя VK ID ${vkId}?`,
            confirm: () => changeBlock(vkId, action),
          });
        }
      }}>
        <fieldset disabled={busy}>
          <label>VK ID пользователя
            <input value={vkId} onChange={(event) => setVkId(event.target.value)} inputMode="numeric"
              pattern="[1-9][0-9]{0,19}" maxLength={20} required />
          </label>
          <div className="admin-actions">
            <button type="submit" className="secondary-button" value="check">Проверить</button>
            <button type="submit" className="secondary-button" value="block">Заблокировать</button>
            <button type="submit" className="secondary-button" value="unblock">Разблокировать</button>
          </div>
        </fieldset>
      </form>
    </section>
  );
}
