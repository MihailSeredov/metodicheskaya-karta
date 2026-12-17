import { useEffect, useRef, useState } from "react";
import LoadingStatus from "./LoadingStatus.jsx";

export default function PrivacyPanel({ token, requestApi, onOpenSupport, onWithdraw }) {
  const [record, setRecord] = useState(null);
  const [loading, setLoading] = useState(Boolean(token));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const dialog = useRef(null);
  const withdrawalDialog = useRef(null);
  const [withdrawalError, setWithdrawalError] = useState("");
  const sending = useRef(false);
  const heading = useRef(null);

  useEffect(() => {
    heading.current?.focus();
  }, []);

  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    requestApi("/api/privacy/deletion-request", { token, signal: controller.signal }).then(({ request }) => {
      if (!controller.signal.aborted) setRecord(request);
    }).catch((failure) => {
      if (!controller.signal.aborted) setError(failure.message);
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [token, requestApi, revision]);

  async function submit(event) {
    event.preventDefault();
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError("");
    try {
      const { request } = await requestApi("/api/privacy/deletion-request", { token, method: "POST" });
      setRecord(request);
      dialog.current?.close();
      heading.current?.focus();
    } catch (failure) {
      setError(failure.message);
      dialog.current?.close();
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  async function withdraw(event) {
    event.preventDefault();
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setWithdrawalError("");
    try {
      await requestApi("/api/privacy/withdraw-consent", { token, method: "POST" });
      withdrawalDialog.current?.close();
      onWithdraw();
    } catch (failure) {
      if (failure.code === "CONSENT_REQUIRED") {
        withdrawalDialog.current?.close();
        onWithdraw();
      } else {
        setWithdrawalError(failure.message);
      }
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return (
    <section className="material-item privacy-panel" aria-labelledby="privacy-title">
      <h2 id="privacy-title" tabIndex={-1} ref={heading}>Персональные данные</h2>
      <p>Вы можете обратиться к оператору витрины с запросом на удаление данных, связанных с вашим аккаунтом ВКонтакте.</p>
      {!token && <p>Для самостоятельной подачи запроса откройте витрину через ВКонтакте.</p>}
      {token && loading && <LoadingStatus>Проверяем статус запроса…</LoadingStatus>}
      {error && <p role="alert">{error}</p>}
      {token && error && (
        <button type="button" className="secondary-button" onClick={() => {
          setLoading(true);
          setError("");
          setRevision((value) => value + 1);
        }}>Проверить статус</button>
      )}
      {token && !loading && !error && !record && (
        <button type="button" className="secondary-button" onClick={() => dialog.current.showModal()}>
          Запросить удаление моих данных
        </button>
      )}
      {record && (
        <p role="status">
          Запрос № {record.id} · {record.status === "in_progress" ? "В работе" : "Ожидает рассмотрения"} ·{" "}
          <time dateTime={record.requestedAt}>{new Date(record.requestedAt).toLocaleString("ru-RU")}</time>
        </p>
      )}
      {token && <p><button type="button" className="secondary-button" disabled={busy}
        onClick={() => withdrawalDialog.current.showModal()}>Отозвать согласие</button></p>}
      <h3>Если вход недоступен</h3>
      <p>Обратитесь в поддержку витрины, чтобы подтвердить личность и подать запрос.</p>
      <button type="button" className="secondary-button" onClick={onOpenSupport}>Открыть помощь и поддержку</button>
      <dialog ref={dialog} className="material-item privacy-dialog" aria-labelledby="privacy-confirm-title"
        aria-describedby="privacy-confirm-description" onCancel={(event) => { if (busy) event.preventDefault(); }}>
        <h3 id="privacy-confirm-title">Отправить запрос на удаление данных?</h3>
        <p id="privacy-confirm-description">
          Запрос поступит оператору витрины. Когда оператор начнёт исполнение, текущие сессии завершатся и вход будет приостановлен.
          Данные и публикации при отправке запроса сохранятся. Порядок их дальнейшей обработки определяет оператор.
        </p>
        <form className="admin-actions" onSubmit={submit}>
          <button type="button" className="secondary-button" disabled={busy} onClick={() => dialog.current.close()}>Отмена</button>
          <button type="submit" className="primary-button" disabled={busy}>{busy ? "Отправляем…" : "Подтвердить запрос"}</button>
        </form>
      </dialog>
      <dialog ref={withdrawalDialog} className="material-item privacy-dialog" aria-labelledby="privacy-withdraw-title"
        onCancel={(event) => { if (busy) event.preventDefault(); }}>
        <h3 id="privacy-withdraw-title">Отозвать согласие?</h3>
        <p>Ваши сессии завершатся. Для удаления данных подайте отдельный запрос перед отзывом или обратитесь в поддержку.</p>
        {withdrawalError && <p role="alert">{withdrawalError}</p>}
        <form className="admin-actions" onSubmit={withdraw}>
          <button type="button" className="secondary-button" disabled={busy} onClick={() => withdrawalDialog.current.close()}>Отмена</button>
          <button type="submit" className="primary-button" disabled={busy}>Подтвердить отзыв</button>
        </form>
      </dialog>
    </section>
  );
}
