import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import bridge from "@vkontakte/vk-bridge";
import AdminPanel from "./AdminPanel.jsx";
import Icon from "./Icon.jsx";
import RussiaMap from "./RussiaMap.jsx";
import PlaceSearch from "./PlaceSearch.jsx";
import { placeLabel } from "./place-label.js";
import atmosphere from "./assets/atmosphere-workspace.jpg";
import "./App.css";

const expiredSession = {
  status: "expired",
  message: "Сессия завершилась. Откройте приложение заново через ВКонтакте.",
};
let bridgeInitialization;

function initializeBridge() {
  if (!bridgeInitialization) {
    let timeout;
    const deadline = new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error("ВКонтакте не ответил на запрос инициализации.")), 10_000);
    });
    bridgeInitialization = Promise.race([bridge.send("VKWebAppInit"), deadline])
      .then(({ result }) => {
        if (!result) throw new Error("Не удалось инициализировать VK Bridge.");
      })
      .finally(() => clearTimeout(timeout));
  }
  return bridgeInitialization;
}

function externalUrl(value) {
  try {
    const url = new URL(value);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) {
      return url.href;
    }
  } catch {
    return null;
  }
  return null;
}



async function requestApi(path, { body, token, signal, method = body ? "POST" : "GET" } = {}) {
  let response;
  try {
    response = await fetch(path, {
      method,
      headers: {
        ...(body && { "Content-Type": "application/json" }),
        ...(token && { Authorization: "Bearer " + token }),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal,
      referrerPolicy: "no-referrer",
    });
  } catch {
    throw new Error("Не удалось подключиться к серверу.");
  }

  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(data?.error || "Ошибка API (HTTP " + response.status + ").");
    error.status = response.status;
    error.code = data?.code;
    throw error;
  }
  if (!data) throw new Error("Сервер вернул некорректный ответ.");
  return data;
}

function App() {
  const [authInfo, setAuthInfo] = useState({
    status: "checking",
    message: "Проверяем авторизацию...",
  });
  const [adminBusy, setAdminBusy] = useState(false);
  const [adminOpen, setAdminOpen] = useState(false);
  const [adminNotice, setAdminNotice] = useState("");
  const [cities, setCities] = useState([]);
  const [materials, setMaterials] = useState([]);
  const [catalog, setCatalog] = useState({ loading: true, error: "" });
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [submission, setSubmission] = useState("");
  const submitting = useRef(false);
  const [cityError, setCityError] = useState("");
  const [materialError, setMaterialError] = useState("");
  const [selectedCity, setSelectedCity] = useState("");
  const [cityQuery, setCityQuery] = useState("");
  const [focusPoint, setFocusPoint] = useState(null);
  const [cityMode, setCityMode] = useState("search");
  const [geoPlace, setGeoPlace] = useState(null);
  const [confirmMatch, setConfirmMatch] = useState(false);
  const [pendingCityPoint, setPendingCityPoint] = useState(null);
  const [newCityName, setNewCityName] = useState("");
  const [showForm, setShowForm] = useState(false);
  const [search, setSearch] = useState("");

  const [form, setForm] = useState({
    cityId: "",
    title: "",
    author: "",
    url: "",
    description: "",
  });


  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };

    async function loadCatalog() {
      try {
        const [loadedCities, loadedMaterials] = await Promise.all([
          requestApi("/api/cities", options),
          requestApi("/api/materials", options),
        ]);
        if (controller.signal.aborted) return;
        if (!Array.isArray(loadedCities) || !Array.isArray(loadedMaterials)) {
          throw new Error("Сервер вернул некорректный список.");
        }
        const ids = new Set(loadedCities.map((city) => city.id));
        setCities(loadedCities);
        setMaterials(loadedMaterials);
        setSelectedCity((previous) => ids.has(previous) ? previous : "");
        setForm((previous) => ids.has(previous.cityId) || !previous.cityId
          ? previous : { ...previous, cityId: "" });
        setCatalog({ loading: false, error: "" });
      } catch (error) {
        if (!controller.signal.aborted) {
          setCatalog({ loading: false, error: error.message });
        }
      }
    }

    loadCatalog();
    return () => controller.abort();
  }, [loadAttempt]);

  useEffect(() => {
    const controller = new AbortController();

    async function loginWithVK() {
      const launchParams = window.location.search.slice(1);
      const params = new URLSearchParams(launchParams);
      if (!params.has("sign") || !params.has("vk_user_id")) {
        setAuthInfo({
          status: "outside-vk",
          message: "Откройте приложение через ВКонтакте для входа.",
        });
        return;
      }

      try {
        await initializeBridge();
        if (controller.signal.aborted) return;
        const { token, user, expiresIn } = await requestApi("/api/auth/vk", {
          body: { launchParams },
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (!token || !user || !Number.isSafeInteger(expiresIn) || expiresIn <= 0) {
          throw new Error("Сервер не вернул данные сессии.");
        }
        setAuthInfo({ status: "authenticated", token, user, expiresAt: Date.now() + expiresIn * 1000 });
      } catch (error) {
        if (!controller.signal.aborted) {
          setAuthInfo({ status: "error", message: error.message || "Ошибка авторизации VK." });
        }
      }
    }

    loginWithVK();
    return () => controller.abort();
  }, []);

  const { expiresAt } = authInfo;
  useEffect(() => {
    if (!expiresAt) return;
    const timer = setTimeout(() => setAuthInfo(expiredSession), Math.max(0, expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [expiresAt]);

  const handleAdminAccess = useCallback((status) => {
    setAdminOpen(false);
    if (status === 401) {
      setAuthInfo(expiredSession);
    } else {
      setAuthInfo((previous) => previous.user
        ? { ...previous, user: { ...previous.user, isAdmin: false } }
        : previous);
      setAdminNotice("Административные права отозваны. Публичная карта доступна.");
    }
  }, []);

  function reloadCatalog() {
    setCatalog({ loading: true, error: "" });
    setLoadAttempt((attempt) => attempt + 1);
  }

  function applyCatalogChange(entity, action, record) {
    if (entity === "cities") {
      const id = record.id;
      setCities((previous) => action === "delete"
        ? previous.filter((city) => city.id !== id)
        : previous.map((city) => city.id === id ? record : city));
      if (action === "delete") {
        setMaterials((previous) => previous.filter((item) => item.cityId !== id));
        setSelectedCity((previous) => previous === id ? "" : previous);
        setForm((previous) => previous.cityId === id ? { ...previous, cityId: "" } : previous);
      }
    } else {
      setMaterials((previous) => action === "delete"
        ? previous.filter((item) => item.id !== record.id)
        : previous.map((item) => item.id === record.id ? record : item));
    }
  }

  const catalogReady = !catalog.loading && !catalog.error;
  const canAdd = Boolean(authInfo.token) && catalogReady;
  const writesDisabled = !canAdd || Boolean(submission);
  const selectedCityRecord = cities.find((city) => city.id === selectedCity);
  const selectedCityName = selectedCityRecord?.name;
  const normalizeCityQuery = (text) => text.normalize("NFC").trim().toLowerCase().replaceAll("ё", "е");
  const visibleCities = cities.filter((city) =>
    normalizeCityQuery(placeLabel(city)).includes(normalizeCityQuery(cityQuery)),
  );

  function selectCity(cityId) {
    setSelectedCity(cityId);
    setForm((previous) => ({ ...previous, cityId }));
    setSearch("");
  }

  function focusSavedCity(city) {
    selectCity(city.id);
    setFocusPoint({ x: city.x, y: city.y });
  }

  async function submit(path, body, kind, setError, onSuccess, onError) {
    if (!canAdd || submitting.current) return;

    if (Date.now() >= authInfo.expiresAt) {
      setAuthInfo(expiredSession);
      return;
    }

    submitting.current = true;
    setSubmission(kind);
    setError("");

    try {
      const data = await requestApi(path, { body, token: authInfo.token });
      onSuccess(data);
    } catch (error) {
      if (error.status === 401) {
        setAuthInfo(expiredSession);
      }
      setError(error.message);
      onError?.(error);
    } finally {
      submitting.current = false;
      setSubmission("");
    }
  }

  const cityMaterials = useMemo(() => {
    const query = search.toLowerCase().trim();

    return materials.filter((item) => {
      const matchesCity = item.cityId === selectedCity;
      const text = `${item.title} ${item.author} ${item.description}`;
      return matchesCity && text.toLowerCase().includes(query);
    });
  }, [materials, selectedCity, search]);

  function clearPlace() {
    setGeoPlace(null);
    setConfirmMatch(false);
    setPendingCityPoint(null);
    setNewCityName("");
    setCityError("");
  }

  function switchCityMode(mode) {
    clearPlace();
    setCityMode(mode);
  }

  function handleMapPoint(point) {
    if (!canAdd || submitting.current) return;
    switchCityMode("manual");
    setPendingCityPoint(point);
  }

  function selectPlace(place) {
    clearPlace();
    setGeoPlace(place);
    setFocusPoint(place);
  }

  function saveCity(body) {
    submit("/api/cities", body, "city", setCityError, (city) => {
      setCities((previous) => [...previous, city]);
      selectCity(city.id);
      clearPlace();
    }, (error) => setConfirmMatch(error.code === "POSSIBLE_MANUAL_MATCH"));
  }

  function addCity(event) {
    event.preventDefault();
    const name = newCityName.trim();
    if (name && pendingCityPoint) saveCity({ name, ...pendingCityPoint });
  }

  function updateForm(event) {
    const { name, value } = event.target;
    setForm((previous) => ({
      ...previous,
      [name]: name === "cityId" ? Number(value) : value,
    }));
  }

  function addMaterial(event) {
    event.preventDefault();
    if (!canAdd || submitting.current) return;

    const { cityId } = form;
    if (!cities.some((city) => city.id === cityId)) {
      setMaterialError("Выберите город.");
      return;
    }

    submit("/api/materials", form, "material", setMaterialError, (material) => {
      const { city_id: savedCityId, ...savedMaterial } = material;
      setMaterials((previous) => [{ ...savedMaterial, cityId: savedCityId }, ...previous]);
      selectCity(savedCityId);
      setShowForm(false);
      setForm({ cityId: savedCityId, title: "", author: "", url: "", description: "" });
    });
  }

  function openMaterialForm(cityId = selectedCity) {
    if (!canAdd || submitting.current || !cities.length) return;
    setMaterialError("");
    setForm((previous) => ({ ...previous, cityId: cityId || cities[0].id }));
    setShowForm(true);
  }

  return (
    <div className="app">
      <header className="topbar">
        <a
          className="brand"
          href="#"
          onClick={(event) => event.preventDefault()}
        >
          <span className="brand-icon"><Icon name="book" /></span>
          <span>
            <strong>Методическая витрина</strong>
            <small>Закрытый клуб педагогов</small>
          </span>
        </a>

        <div className="account">
          <span className="account-status" role="status">
            {authInfo.status === "authenticated" ? (
              <>
                ВКонтакте · ID {authInfo.user.vkUserId} ·{" "}
                {authInfo.user.isAdmin
                  ? "Администратор"
                  : "Педагог"}
              </>
            ) : (
              authInfo.message
            )}
          </span>
          {authInfo.user?.isAdmin && (
            <button
              className="secondary-button"
              type="button"
              disabled={Boolean(submission) || adminBusy}
              onClick={() => {
                if (!adminOpen) reloadCatalog();
                setAdminOpen(!adminOpen);
              }}
            >
              {adminOpen ? "Вернуться к карте" : "Панель администратора"}
            </button>
          )}
          {adminNotice && <p role="status">{adminNotice}</p>}
        </div>
      </header>


      {adminOpen && authInfo.user?.isAdmin ? (
        <AdminPanel
          token={authInfo.token}
          busy={adminBusy}
          setBusy={setAdminBusy}
          userId={authInfo.user.vkUserId}
          cities={cities}
          materials={materials}
          catalog={catalog}
          reloadCatalog={reloadCatalog}
          requestApi={requestApi}
          onAccessLost={handleAdminAccess}
          onCatalogChange={applyCatalogChange}
        />
      ) : (
      <main className="page">
        <section className="intro" aria-labelledby="welcome-heading">
          <img className="intro-image" src={atmosphere} alt="" fetchPriority="high" />
          <div className="intro-content">
            <p className="eyebrow">ЕДИНОЕ ПРОСТРАНСТВО ПЕДАГОГОВ</p>
            <p className="intro-title" id="welcome-heading">Полезные идеи<br />со всей России</p>
            <p className="subtitle">
              Выбирайте город на карте и знакомьтесь с
              методическими материалами коллег.
            </p>

            <button
              className="primary-button"
              disabled={Boolean(submission) || (!showForm && (!canAdd || !cities.length))}
              onClick={() =>
                showForm
                  ? setShowForm(false)
                  : openMaterialForm()
              }
            >
              <Icon name="notebook" />
              {showForm ? "Закрыть форму" : "Добавить материал"}
            </button>
          </div>
        </section>

        {catalog.loading && <p role="status">Загружаем города и материалы…</p>}
        {catalog.error && (
          <div>
            <p role="alert">Не удалось загрузить города и материалы. {catalog.error}</p>
            <button
              className="secondary-button"
              onClick={reloadCatalog}
            >
              Повторить загрузку
            </button>
          </div>
        )}

        {showForm && (
          <form className="material-form material-create" onSubmit={addMaterial}>
            <h2><Icon name="notebook" /> Новый материал</h2>
            <p>
              Добавьте ссылку на публикацию или разработку
              в ВКонтакте.
            </p>

            <label>
              Город
              <select
                name="cityId"
                disabled={writesDisabled}
                value={form.cityId}
                onChange={updateForm}
                required
              >
                <option value="" disabled>
                  Выберите город
                </option>
                {cities.map((city) => (
                  <option key={city.id} value={city.id}>
                    {placeLabel(city)}
                  </option>
                ))}
              </select>
            </label>

            <label>
              Название материала
              <input
                name="title"
                disabled={writesDisabled}
                maxLength={200}
                value={form.title}
                onChange={updateForm}
                placeholder="Например, игровые технологии"
                required
              />
            </label>

            <label>
              Имя автора
              <input
                name="author"
                disabled={writesDisabled}
                maxLength={150}
                value={form.author}
                onChange={updateForm}
                placeholder="Имя и фамилия"
                required
              />
            </label>

            <label>
              Ссылка на материал
              <input
                name="url"
                disabled={writesDisabled}
                type="url"
                value={form.url}
                onChange={updateForm}
                placeholder="https://vk.com/..."
                required
              />
            </label>

            <label>
              Описание
              <textarea
                name="description"
                disabled={writesDisabled}
                maxLength={3000}
                value={form.description}
                onChange={updateForm}
                placeholder="Краткое описание материала"
                rows="3"
              />
            </label>

            {materialError && <p role="alert">{materialError}</p>}
            <button className="primary-button" type="submit" disabled={writesDisabled}>
              {submission === "material" ? "Сохраняем…" : "Добавить материал"}
            </button>
          </form>
        )}

        <div className="workspace">
          <section className="map-card" aria-labelledby="showcase-title">
            <header className="showcase-heading">
              <h1 id="showcase-title">Методическая витрина педагогов России</h1>
              <span className="city-counter">
                {catalogReady ? cities.length + " городов" : "—"}
              </span>
            </header>
            <div className="showcase-description">
              <p>Единое пространство для обмена педагогическим опытом, методическими разработками и полезными образовательными материалами.</p>
              <p>Открывайте новые идеи, знакомьтесь с опытом коллег из разных городов России и делитесь собственными наработками</p>
            </div>
            <details className="showcase-guide">
              <summary>Как пользоваться витриной?</summary>
              <ol>
                <li>Выберите город на карте или воспользуйтесь поиском.</li>
                <li>Ознакомьтесь с материалами педагогов выбранного города.</li>
                <li>Добавьте свой город, если его ещё нет на карте.</li>
                <li>Поделитесь собственными методическими материалами.</li>
              </ol>
              <p>Для добавления городов и материалов необходима авторизация через ВКонтакте.</p>
            </details>

            {canAdd && (
              <div className="place-picker">
                <div className="place-modes" role="group" aria-label="Способ добавления населённого пункта">
                  <button type="button" className={cityMode === "search" ? "primary-button" : "secondary-button"}
                    aria-pressed={cityMode === "search"} disabled={writesDisabled}
                    onClick={() => switchCityMode("search")}>Найти по названию</button>
                  <button type="button" className={cityMode === "manual" ? "primary-button" : "secondary-button"}
                    aria-pressed={cityMode === "manual"} disabled={writesDisabled}
                    onClick={() => switchCityMode("manual")}>Указать на карте</button>
                </div>
                {cityMode === "search" ? (
                  <PlaceSearch requestApi={requestApi} token={authInfo.token} disabled={writesDisabled} onSelect={selectPlace} />
                ) : <p>Нажмите на контур, чтобы поставить метку.</p>}
              </div>
            )}

            <RussiaMap
              cities={cities}
              selectedCity={selectedCity}
              pendingCityPoint={geoPlace || pendingCityPoint}
              focusPoint={focusPoint}
              writesDisabled={writesDisabled}
              onSelect={selectCity}
              onAddPoint={handleMapPoint}
            />

            {canAdd && geoPlace && (
              <section className="place-selection" aria-label="Предварительная метка">
                <div>
                  <strong>{geoPlace.name}</strong>
                  <small>{[geoPlace.region, geoPlace.district].filter(Boolean).join(" · ")}</small>
                </div>
                {cityError && <p role="alert">{cityError}</p>}
                <div className="place-modes">
                  <button className="primary-button" type="button" disabled={writesDisabled}
                    onClick={() => saveCity({ geonamesId: geoPlace.id, confirmExistingName: confirmMatch })}>
                    {submission === "city" ? "Сохраняем…" : confirmMatch ? "Всё равно добавить отдельно" : "Подтвердить добавление"}
                  </button>
                  <button className="secondary-button" type="button" disabled={writesDisabled} onClick={clearPlace}>Отмена</button>
                </div>
              </section>
            )}

            {pendingCityPoint && (
              <form
                className="material-form"
                onSubmit={addCity}
              >
                <h2><Icon name="pin" /> Добавить город</h2>
                <p>
                  Укажите название города для выбранной точки.
                </p>

                <label>
                  Название города
                  <input
                    value={newCityName}
                    maxLength={100}
                    disabled={writesDisabled}
                    onChange={(event) =>
                      setNewCityName(event.target.value)
                    }
                    placeholder="Например, Челябинск"
                    required
                    autoFocus
                  />
                </label>

                {cityError && <p role="alert">{cityError}</p>}
                <button
                  className="primary-button"
                  type="submit"
                  disabled={writesDisabled}
                >
                  {submission === "city" ? "Сохраняем…" : "Добавить город"}
                </button>

                <button
                  className="secondary-button"
                  type="button"
                  disabled={submission === "city"}
                  onClick={clearPlace}
                >
                  Отмена
                </button>
              </form>
            )}

            <div className="map-legend">
              <span className="legend-dot" />
              Выбранный город
              <span className="legend-note">
                Контур: Natural Earth
              </span>
            </div>

            {catalogReady && cities.length > 0 && (
              <input
                type="search"
                className="search-input"
                value={cityQuery}
                aria-label="Поиск по добавленным населённым пунктам"
                placeholder="Поиск города на карте"
                aria-controls="saved-city-list"
                onChange={(event) => setCityQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && cityQuery.trim() && visibleCities.length === 1) {
                    focusSavedCity(visibleCities[0]);
                  }
                }}
              />
            )}
            <div className="city-list" id="saved-city-list">
              {visibleCities.map((city) => (
                <button
                  key={city.id}
                  className={`city-chip ${
                    selectedCity === city.id ? "selected" : ""
                  }`}
                  aria-pressed={selectedCity === city.id}
                  onClick={() => focusSavedCity(city)}
                >
                  <Icon name="pin" />
                  <span className="city-chip-label">{city.name}{city.region && <small>{city.region}</small>}</span>
                  <span className="city-chip-count">
                    {
                      materials.filter(
                        (item) => item.cityId === city.id
                      ).length
                    }
                  </span>
                </button>
              ))}

              {catalogReady && cities.length > 0 && visibleCities.length === 0 && (
                <p className="demo-note" role="status">Населённые пункты не найдены.</p>
              )}
              {catalogReady && cities.length === 0 && (
                <p className="demo-note">
                  Городов пока нет.
                  {canAdd && " Нажмите на контур карты, чтобы добавить первый город."}
                </p>
              )}
            </div>
          </section>

          <section className="materials-card">
            <div className="section-heading">
              <div>
                <p className="eyebrow">МАТЕРИАЛЫ ГОРОДА</p>
                <h2>{selectedCityName || "Выберите город"}</h2>
                {selectedCityRecord?.region && <p>{selectedCityRecord.region}</p>}
                {catalogReady && <p>{cityMaterials.length} материалов</p>}
              </div>
              <span className="city-icon"><Icon name="book" /></span>
            </div>

            <input
              className="search-input"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Поиск по материалам..."
              aria-label="Поиск по материалам"
            />

            <div className="materials-list">
              {cityMaterials.map((item) => {
                const url = externalUrl(item.url);
                return (
                  <article className="material-item" key={item.id}>
                    <span className="material-tag"><Icon name="pin" />{selectedCityRecord && placeLabel(selectedCityRecord)}</span>
                    <h3>{item.title}</h3>
                    <p>
                      {item.description || "Описание не добавлено."}
                    </p>

                    <div className="material-footer">
                      <span>Автор: {item.author}</span>
                      {url && (
                        <a href={url} target="_blank" rel="noopener noreferrer">
                          Открыть материал ↗
                        </a>
                      )}
                    </div>
                  </article>
                );
              })}

              {catalogReady && cityMaterials.length === 0 && (
                <div className="empty-state">
                  <span className="empty-icon"><Icon name={selectedCity ? "book" : "pin"} /></span>
                  <h3>
                    {selectedCity
                      ? (search.trim() ? "Ничего не найдено" : "Пока нет материалов")
                      : "Выберите город на карте"}
                  </h3>
                  {!selectedCity && canAdd && (
                    <p>Чтобы добавить город, нажмите на контур карты.</p>
                  )}

                  {selectedCity && canAdd && !search.trim() && (
                    <button
                      className="secondary-button"
                      disabled={writesDisabled}
                      onClick={() => openMaterialForm(selectedCity)}
                    >
                      Добавить материал
                    </button>
                  )}
                </div>
              )}
            </div>
          </section>
        </div>

        <footer className="footer">
          <span>Методическая витрина педагогов России</span>
          <span>Закрытый клуб педагогов</span>
        </footer>
      </main>
      )}
    </div>
  );
}

export default App;
