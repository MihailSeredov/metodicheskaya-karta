import { useEffect, useRef, useState } from "react";
import LoadingStatus from "./LoadingStatus.jsx";

const listPath = "/api/admin/deletion-requests";

export default function DeletionRequestsPanel({ token, userId, requestApi, onAccessLost }) {
  const [page, setPage] = useState(null);
  const [cursor, setCursor] = useState(0);
  const [revision, setRevision] = useState(0);
  const [pending, setPending] = useState(null);
  const [completing, setCompleting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState(null);
  const sending = useRef(false);
  const dialog = useRef(null);

  useEffect(() => {
    const controller = new AbortController();
    requestApi(listPath + (cursor ? "?after=" + cursor : ""), { token, signal: controller.signal }).then((data) => {
      if (!controller.signal.aborted) setPage(data);
    }).catch((error) => {
      if (controller.signal.aborted) return;
      if (error.status === 401 || error.code === "ADMIN_REQUIRED") onAccessLost(error.status);
      else setFeedback({ error: true, message: error.message });
    });
    return () => controller.abort();
  }, [cursor, revision, requestApi, token, onAccessLost]);

  async function start(event) {
    event.preventDefault();
    if (!pending || sending.current) return;
    sending.current = true;
    setBusy(true);
    setFeedback(null);
    try {
      await requestApi(`${listPath}/${pending.id}/${completing ? "complete" : "start"}`, {
        token, method: "POST", body: completing ? { confirmed: true } : undefined,
      });
      if (pending.vkUserId === userId) onAccessLost(401);
      else {
        setFeedback({ message: completing ? "Заявка исполнена. Зафиксируйте подтверждение и сообщите результат заявителю."
          : "Запрос принят в работу. Сессии пользователя отозваны." });
        setRevision((value) => value + 1);
      }
    } catch (error) {
      if (error.status === 401 || error.code === "ADMIN_REQUIRED" || error.code === "USER_BLOCKED") onAccessLost(error.status);
      else setFeedback({ error: true, message: error.message });
    } finally {
      dialog.current?.close();
      sending.current = false;
      setBusy(false);
    }
  }

  function navigate(next) {
    setPage(null);
    setFeedback(null);
    setCursor(next);
  }

  return (
    <section aria-labelledby="deletion-requests-title" className="moderation-panel">
      <h2 id="deletion-requests-title">Запросы на удаление данных</h2>
      <p>При начале исполнения вход пользователя приостанавливается. Дальнейшую обработку записей определяет оператор.</p>
      <div className="admin-actions">
        <button className="secondary-button" type="button" disabled={busy} onClick={() => {
          setFeedback(null);
          setRevision((value) => value + 1);
        }}>Обновить список</button>
        {cursor > 0 && <button className="secondary-button" type="button" onClick={() => navigate(0)}>К началу списка</button>}
        {page?.next && <button className="secondary-button" type="button" onClick={() => navigate(page.next)}>Следующие заявки</button>}
      </div>
      {feedback && <p role={feedback.error ? "alert" : "status"}>{feedback.message}</p>}
      {!page && !feedback?.error && <LoadingStatus>Загружаем заявки…</LoadingStatus>}
      {page?.requests.length === 0 && <p>Запросов нет.</p>}
      <ul className="admin-list">
        {page?.requests.map((record) => (
          <li className="material-item admin-row" key={record.id}>
            <div>
              <strong>Запрос № {record.id}{record.vkUserId && ` · VK ID ${record.vkUserId}`}</strong>
              <p>Поступил <time dateTime={record.requestedAt}>{new Date(record.requestedAt).toLocaleString("ru-RU")}</time></p>
              <p>{record.status === "pending" ? "Ожидает рассмотрения"
                : record.status === "completed" ? "Исполнен в приложении" : "В работе · вход приостановлен"}</p>
              {record.startedAt && <p>Начат <time dateTime={record.startedAt}>{new Date(record.startedAt).toLocaleString("ru-RU")}</time></p>}
            </div>
            {record.status === "pending" && (
              <button type="button" className="secondary-button" disabled={busy} onClick={() => {
                setPending(record);
                setCompleting(false);
                dialog.current.showModal();
              }}>Начать исполнение</button>
            )}
            {record.status === "in_progress" && page.completionEnabled && (
              <button type="button" className="secondary-button" disabled={busy} onClick={() => {
                setPending(record);
                setCompleting(true);
                dialog.current.showModal();
              }}>Исполнить удаление</button>
            )}
          </li>
        ))}
      </ul>
      <dialog ref={dialog} className="material-item privacy-dialog" aria-labelledby="deletion-start-title"
        aria-describedby="deletion-start-details" onCancel={(event) => { if (busy) event.preventDefault(); }}>
        <h3 id="deletion-start-title">{completing ? "Исполнить удаление" : "Начать исполнение"} запроса № {pending?.id}?</h3>
        <p id="deletion-start-details">
          {completing
            ? "Будут удалены публикации этого аккаунта и его служебные связи. Перед подтверждением проверьте основания хранения, упоминания в чужих публикациях и связанные записи вне приложения."
            : `Сессии VK ID ${pending?.vkUserId} перестанут действовать, а его публикации будут скрыты до решения.`}
        </p>
        <form className="admin-actions" onSubmit={start}>
          <button className="secondary-button" type="button" disabled={busy} onClick={() => dialog.current.close()}>Отмена</button>
          <button className="primary-button" type="submit" disabled={busy}>
            {completing ? "Подтвердить удаление" : "Подтвердить начало"}
          </button>
        </form>
      </dialog>
    </section>
  );
}
