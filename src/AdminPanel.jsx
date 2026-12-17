import { useEffect, useRef, useState } from "react";
import Icon from "./Icon.jsx";
import PlaceSearch from "./PlaceSearch.jsx";
import { placeLabel } from "./place-label.js";
import RussiaMap from "./RussiaMap.jsx";
import ModerationPanel from "./ModerationPanel.jsx";
import DeletionRequestsPanel from "./DeletionRequestsPanel.jsx";
import LoadingStatus from "./LoadingStatus.jsx";

const sections = [
  ["cities", "Города", "pin"],
  ["materials", "Публикации", "book"],
  ["admins", "Администраторы", "notebook"],
  ["reports", "Жалобы", "notebook"],
  ["deletion", "Запросы на удаление данных", "notebook"],
];

function Editor({ entity, record, cities, busy, onSave, onCancel, requestApi, token, matchWarning, onNewPlace }) {
  const formRef = useRef(null);
  const [chosenPlace, setChosenPlace] = useState(null);
  useEffect(() => { formRef.current?.focus(); }, []);
  const cityFields = [
    ["name", "Название города", 100],
    ["x", "Координата X", 960],
    ["y", "Координата Y", 410],
  ];
  const materialFields = [
    ["title", "Название публикации", 200],
    ["author", "Автор", 150],
    ["url", "Ссылка", 2048],
  ];

  function submit(event) {
    event.preventDefault();
    if (chosenPlace) {
      onSave({ geonamesId: chosenPlace.id, confirmExistingName: matchWarning === chosenPlace.id });
      return;
    }
    const values = Object.fromEntries(new FormData(event.currentTarget));
    if (entity === "cities") {
      values.x = Number(values.x);
      values.y = Number(values.y);
    } else {
      values.cityId = Number(values.cityId);
    }
    onSave(values);
  }

  return (
    <form className="material-form admin-form" ref={formRef} tabIndex={-1} onSubmit={submit}>
      <fieldset disabled={busy}>
        <legend>Редактирование {entity === "cities" ? "города" : "публикации"}</legend>
        {entity === "cities" && (
          <div className="place-picker">
            <PlaceSearch requestApi={requestApi} token={token} disabled={busy}
              onSelect={(place) => {
                setChosenPlace(place);
                onNewPlace();
              }} />
            {chosenPlace && (
              <>
                <p className="place-edit-summary">Новое положение: <strong>{placeLabel(chosenPlace)}</strong></p>
                <RussiaMap cities={[]} pendingCityPoint={chosenPlace} focusPoint={chosenPlace} writesDisabled />
                <button className="secondary-button" type="button" onClick={() => {
                  setChosenPlace(null);
                  onNewPlace();
                }}>Вернуться к ручным координатам</button>
              </>
            )}
          </div>
        )}
        {!chosenPlace && (entity === "cities" ? cityFields : materialFields).map(([name, label, limit]) => {
          const coordinate = name === "x" || name === "y";
          return (
            <label key={name}>
              {label}
              <input
                name={name}
                defaultValue={record[name]}
                type={coordinate ? "number" : name === "url" ? "url" : "text"}
                min={coordinate ? 0 : undefined}
                max={coordinate ? limit : undefined}
                step={coordinate ? "any" : undefined}
                maxLength={coordinate ? undefined : limit}
                required
              />
            </label>
          );
        })}
        {entity === "materials" && (
          <>
            <label>
              Город
              <select name="cityId" defaultValue={record.cityId} required>
                {cities.map((city) => <option key={city.id} value={city.id}>{placeLabel(city)}</option>)}
              </select>
            </label>
            <label>
              Описание
              <textarea name="description" defaultValue={record.description} maxLength={3000} rows={3} />
            </label>
          </>
        )}
        <div className="admin-actions">
          <button className="primary-button" type="submit">
            {chosenPlace ? (matchWarning === chosenPlace.id ? "Сохранить как отдельный пункт" : "Подтвердить новое положение") : "Сохранить"}
          </button>
          <button className="secondary-button" type="button" onClick={onCancel}>Отмена</button>
        </div>
      </fieldset>
    </form>
  );
}

export default function AdminPanel({
  token, userId, busy, setBusy, cities, materials, catalog, reloadCatalog, requestApi, onAccessLost, onCatalogChange,
}) {
  const [section, setSection] = useState("cities");
  const [search, setSearch] = useState("");
  const [editor, setEditor] = useState(null);
  const [confirmation, setConfirmation] = useState(null);
  const [admins, setAdmins] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [feedback, setFeedback] = useState(null);
  const writing = useRef(false);
  const confirmationRef = useRef(null);

  useEffect(() => {
    if (confirmation) confirmationRef.current?.focus();
  }, [confirmation]);

  useEffect(() => {
    const controller = new AbortController();
    async function loadAdmins() {
      try {
        const list = await requestApi("/api/admins", { token, signal: controller.signal });
        if (!controller.signal.aborted) setAdmins(list);
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error.status === 401 || error.code === "ADMIN_REQUIRED") {
          onAccessLost(error.status);
        } else {
          setLoadError(error.message);
        }
      }
    }

    loadAdmins();
    return () => controller.abort();
  }, [token, attempt, requestApi, onAccessLost]);

  useEffect(() => {
    const controller = new AbortController();
    let checking = false;
    async function checkAccess() {
      if (checking || controller.signal.aborted) return;
      checking = true;
      try {
        const { user } = await requestApi("/api/me", { token, signal: controller.signal });
        if (!controller.signal.aborted && !user.isAdmin) onAccessLost(403);
      } catch (error) {
        if (!controller.signal.aborted && error.status === 401) onAccessLost(401);
      } finally {
        checking = false;
      }
    }

    const interval = setInterval(checkAccess, 30_000);
    window.addEventListener("focus", checkAccess);
    return () => {
      controller.abort();
      clearInterval(interval);
      window.removeEventListener("focus", checkAccess);
    };
  }, [token, requestApi, onAccessLost]);

  async function mutate(path, method, body, message, apply) {
    if (writing.current) return;
    writing.current = true;
    setBusy(true);
    setFeedback(null);
    try {
      const data = await requestApi(path, { token, method, body });
      apply(data);
      setEditor(null);
      setConfirmation(null);
      setFeedback({ message });
    } catch (error) {
      if (error.status === 401 || error.code === "ADMIN_REQUIRED") {
        onAccessLost(error.status);
      } else {
        if (error.code === "MATERIAL_COUNT_CHANGED") {
          setConfirmation(null);
          reloadCatalog();
        }
        setFeedback({ error: true, message: error.message, match: error.code === "POSSIBLE_MANUAL_MATCH" ? body?.geonamesId : null });
      }
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }

  const cityNames = new Map(cities.map((city) => [city.id, placeLabel(city)]));
  const materialCounts = new Map();
  for (const { cityId } of materials) {
    materialCounts.set(cityId, (materialCounts.get(cityId) || 0) + 1);
  }

  const query = search.trim().toLowerCase();
  const records = (section === "cities" ? cities : materials).filter((record) =>
    (section === "cities"
      ? placeLabel(record)
      : [record.title, record.author, record.description, record.url, cityNames.get(record.cityId)].join(" ")
    ).toLowerCase().includes(query),
  );

  function selectSection(next) {
    setSection(next);
    setSearch("");
    setEditor(null);
    setConfirmation(null);
    setFeedback(null);
  }

  function requestDeletion(record) {
    setEditor(null);
    setFeedback(null);
    setConfirmation(record);
  }

  function deleteConfirmed() {
    const record = confirmation;
    const self = section === "admins" && record.vkUserId === userId;
    const id = section === "admins" ? record.vkUserId : record.id;
    const count = section === "cities" ? "?expectedMaterialCount=" + (materialCounts.get(id) || 0) : "";
    mutate("/api/" + section + "/" + id + count, "DELETE", undefined, "Удаление выполнено.", () => {
      if (self) {
        onAccessLost(403);
      } else if (section === "admins") {
        setAdmins((previous) => previous.filter((admin) => admin.vkUserId !== id));
      } else {
        onCatalogChange(section, "delete", record);
      }
    });
  }

  const catalogSection = section !== "admins";

  return (
    <main className="page admin-panel">
      <div className="admin-heading">
        <span className="city-icon"><Icon name="notebook" /></span>
        <h1>Панель администратора</h1>
      </div>
      <nav aria-label="Разделы панели" className="admin-actions">
        {sections.map(([key, label, icon]) => (
          <button
            type="button"
            className={section === key ? "primary-button" : "secondary-button"}
            key={key}
            disabled={busy}
            aria-pressed={section === key}
            onClick={() => selectSection(key)}
          >
            <Icon name={icon} />
            {label}
          </button>
        ))}
      </nav>

      {busy && <LoadingStatus>Выполняем операцию…</LoadingStatus>}
      {feedback && <p role={feedback.error ? "alert" : "status"}>{feedback.message}</p>}

      {confirmation && (
        <section className="material-form admin-form" ref={confirmationRef} tabIndex={-1} aria-label="Подтверждение удаления">
          <p>
            {section === "cities"
              ? `Удалить город «${confirmation.name}»? Будут удалены и связанные материалы. Количество: ${materialCounts.get(confirmation.id) || 0}.`
              : section === "materials"
                ? `Удалить публикацию «${confirmation.title}»?`
                : `Отозвать права администратора у VK ID ${confirmation.vkUserId}?`}
          </p>
          <div className="admin-actions">
            <button className="primary-button" type="button" disabled={busy} onClick={deleteConfirmed}>Подтвердить</button>
            <button className="secondary-button" type="button" disabled={busy} onClick={() => setConfirmation(null)}>Отмена</button>
          </div>
        </section>
      )}

      {section === "deletion" ? (
        <DeletionRequestsPanel token={token} userId={userId} requestApi={requestApi} onAccessLost={onAccessLost} />
      ) : section === "reports" ? (
        <ModerationPanel token={token} requestApi={requestApi} onAccessLost={onAccessLost} onCatalogChange={onCatalogChange} />
      ) : catalogSection ? (
        <>
          {catalog.loading && <LoadingStatus>Загружаем каталог…</LoadingStatus>}
          {catalog.error && (
            <div>
              <p role="alert">{catalog.error}</p>
              <button className="secondary-button" type="button" onClick={reloadCatalog}>Повторить загрузку</button>
            </div>
          )}
          {!catalog.loading && !catalog.error && (
            <>
              <label className="admin-search">
                {section === "cities" ? "Поиск по городам" : "Поиск по публикациям"}
                <input className="search-input" type="search" value={search} onChange={(event) => setSearch(event.target.value)} />
              </label>
              {editor && (
                <Editor
                  key={section + editor.id}
                  entity={section}
                  record={editor}
                  cities={cities}
                  busy={busy}
                  token={token}
                  requestApi={requestApi}
                  matchWarning={feedback?.match}
                  onNewPlace={() => setFeedback(null)}
                  onCancel={() => setEditor(null)}
                  onSave={(body) => mutate("/api/" + section + "/" + editor.id, "PUT", body,
                    "Изменения сохранены.", (record) => onCatalogChange(section, "update", record))}
                />
              )}
              {!records.length && <p>Записи не найдены.</p>}
              <ul className="admin-list">
                {records.map((record) => (
                  <li className="material-item admin-row" key={record.id}>
                    <div>
                      <strong>{record.name || record.title}</strong>
                      {section === "cities" && record.region && <p>{record.region}</p>}
                      <p>{section === "cities"
                        ? `X: ${record.x}, Y: ${record.y} · Материалов: ${materialCounts.get(record.id) || 0}`
                        : `${record.author} · ${cityNames.get(record.cityId) || ""}`}</p>
                      {section === "materials" && (
                        <>
                          {record.description && <p>{record.description}</p>}
                          <p>{record.url}</p>
                        </>
                      )}
                    </div>
                    <div className="admin-actions">
                      <button className="secondary-button" type="button" disabled={busy} onClick={() => {
                        setConfirmation(null);
                        setFeedback(null);
                        setEditor(record);
                      }}>Редактировать</button>
                      <button className="secondary-button" type="button" disabled={busy} onClick={() => requestDeletion(record)}>Удалить</button>
                    </div>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      ) : (
        <>
          {loadError ? (
            <div>
              <p role="alert">{loadError}</p>
              <button className="secondary-button" type="button" onClick={() => {
                setLoadError("");
                setAttempt((previous) => previous + 1);
              }}>Повторить загрузку</button>
            </div>
          ) : !admins ? <LoadingStatus>Загружаем администраторов…</LoadingStatus> : (
            <>
              <form className="material-form admin-form" onSubmit={(event) => {
                event.preventDefault();
                const form = event.currentTarget;
                const vkUserId = new FormData(form).get("vkUserId");
                mutate("/api/admins", "POST", { vkUserId }, "Администратор добавлен.", ({ admin }) => {
                  setAdmins((previous) => [...previous, admin]);
                  form.reset();
                });
              }}>
                <fieldset disabled={busy}>
                  <label>
                    VK ID нового администратора
                    <input name="vkUserId" inputMode="numeric" pattern="[1-9][0-9]{0,19}" maxLength={20} required />
                  </label>
                  <button className="primary-button" type="submit">Добавить администратора</button>
                </fieldset>
              </form>
              {admins.length === 1 && <p>Последнего администратора удалить нельзя.</p>}
              <ul className="admin-list">
                {admins.map((record) => (
                  <li className="material-item admin-row" key={record.vkUserId}>
                    <strong>VK ID {record.vkUserId}{record.vkUserId === userId && " · Вы"}</strong>
                    <button className="secondary-button" type="button" disabled={busy || admins.length === 1}
                      onClick={() => requestDeletion(record)}>Отозвать права</button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </main>
  );
}
