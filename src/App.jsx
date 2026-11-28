import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import bridge from "@vkontakte/vk-bridge";
import AdminPanel from "./AdminPanel.jsx";
import Icon from "./Icon.jsx";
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
  const selectedCityName = cities.find((city) => city.id === selectedCity)?.name;

  function selectCity(cityId) {
    setSelectedCity(cityId);
    setForm((previous) => ({ ...previous, cityId }));
    setSearch("");
  }

  async function submit(path, body, kind, setError, onSuccess) {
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

  // Нажатие на контур карты
  function handleMapClick(event) {
    if (!canAdd || submitting.current) return;

    setCityError("");
    const svg = event.currentTarget.ownerSVGElement;
    const rect = svg.getBoundingClientRect();

    const x = Math.round(
      ((event.clientX - rect.left) / rect.width) * 960
    );
    const y = Math.round(
      ((event.clientY - rect.top) / rect.height) * 410
    );

    setPendingCityPoint({ x, y });
    setNewCityName("");
  }

  // Добавление города
  function addCity(event) {
    event.preventDefault();

    const name = newCityName.trim();

    if (!name || !pendingCityPoint || !canAdd || submitting.current) return;

    if (cities.some((city) => city.name.toLowerCase() === name.toLowerCase())) {
      setCityError("Такой город уже добавлен.");
      return;
    }

    submit("/api/cities", { name, ...pendingCityPoint }, "city", setCityError, (city) => {
      setCities((previous) => [...previous, city]);
      selectCity(city.id);
      setPendingCityPoint(null);
      setNewCityName("");
    });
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
            <strong>Методическая карта</strong>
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
            <h1 id="welcome-heading">Полезные идеи<br />со всей России</h1>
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
                    {city.name}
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
          <section className="map-card">
            <div className="section-heading">
              <div>
                <h2><Icon name="pin" /> Карта России</h2>
                <p>
                  {canAdd
                    ? "Нажмите на контур карты, чтобы добавить город."
                    : "Выберите город, чтобы посмотреть материалы."}
                </p>
              </div>
              <span className="city-counter">
                {catalogReady ? cities.length + " городов" : "—"}
              </span>
            </div>

            <div className="map-wrap">
              <svg
                className="russia-map"
                viewBox="0 0 960 410"
                role="img"
                aria-label="Схематичная карта России"
              >
                <defs>
                  <pattern
                    id="mapDots"
                    width="18"
                    height="18"
                    patternUnits="userSpaceOnUse"
                  >
                    <circle
                      cx="2"
                      cy="2"
                      r="1"
                      fill="#c5ac85"
                    />
                  </pattern>
                </defs>

                <rect
                  width="960"
                  height="410"
                  fill="url(#mapDots)"
                />

                <polygon
                  className="land"
                  style={{ cursor: writesDisabled ? "default" : "crosshair" }}
                  onClick={handleMapClick}
                  points="50,160 85,120 130,105 170,75 225,90 265,75 315,100 365,92 410,112 455,105 500,125 550,115 600,140 650,130 695,150 740,160 785,180 840,175 905,200 930,225 900,250 855,258 835,285 790,295 755,325 710,310 665,340 620,325 575,345 530,315 485,325 440,295 395,305 355,280 310,295 270,265 225,275 190,250 150,260 120,225 80,220 55,190"
                />

                {cities.map((city) => {
                  const active = selectedCity === city.id;

                  return (
                    <g
                      key={city.id}
                      className={`map-marker ${active ? "active" : ""}`}
                      onClick={(event) => {
                        event.stopPropagation();
                        selectCity(city.id);
                      }}
                      role="button"
                      tabIndex={0}
                      aria-label={`Материалы города ${city.name}`}
                      onKeyDown={(event) => {
                        if (
                          event.key === "Enter" ||
                          event.key === " "
                        ) {
                          event.preventDefault();
                          selectCity(city.id);
                        }
                      }}
                    >
                      {active && (
                        <circle
                          cx={city.x}
                          cy={city.y}
                          r="15"
                          className="marker-halo"
                        />
                      )}

                      <circle
                        cx={city.x}
                        cy={city.y}
                        r={active ? 7 : 5}
                        className="marker-dot"
                      />

                      <text
                        x={city.x}
                        y={city.y - 13}
                        textAnchor="middle"
                        className="marker-label"
                      >
                        {city.name}
                      </text>
                    </g>
                  );
                })}

                {pendingCityPoint && (
                  <g className="map-marker active">
                    <circle
                      cx={pendingCityPoint.x}
                      cy={pendingCityPoint.y}
                      r="14"
                      className="marker-halo"
                    />
                    <circle
                      cx={pendingCityPoint.x}
                      cy={pendingCityPoint.y}
                      r="6"
                      className="marker-dot"
                    />
                  </g>
                )}
              </svg>
            </div>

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
                  onClick={() => setPendingCityPoint(null)}
                >
                  Отмена
                </button>
              </form>
            )}

            <div className="map-legend">
              <span className="legend-dot" />
              Выбранный город
              <span className="legend-note">
                Карта пока схематичная
              </span>
            </div>

            <div className="city-list">
              {cities.map((city) => (
                <button
                  key={city.id}
                  className={`city-chip ${
                    selectedCity === city.id ? "selected" : ""
                  }`}
                  onClick={() => {
                    selectCity(city.id);
                  }}
                >
                  <Icon name="pin" />
                  {city.name}
                  <span className="city-chip-count">
                    {
                      materials.filter(
                        (item) => item.cityId === city.id
                      ).length
                    }
                  </span>
                </button>
              ))}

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
                    <span className="material-tag"><Icon name="pin" />{selectedCityName}</span>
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
          <span>Методическая карта педагогов России</span>
          <span>Закрытый клуб педагогов</span>
        </footer>
      </main>
      )}
    </div>
  );
}

export default App;
