import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import bridge from "@vkontakte/vk-bridge";
import AdminPanel from "./AdminPanel.jsx";
import ReportMaterial from "./ReportMaterial.jsx";
import PrivacyPanel from "./PrivacyPanel.jsx";
import SupportPanel from "./SupportPanel.jsx";
import LoadingStatus from "./LoadingStatus.jsx";
import LegalPanel from "./LegalPanel.jsx";
import { requestApi as fetchApi } from "./request-api.js";
import { vkAwayUrl } from "./vk-away.js";
import { materialSubmissionKey } from "./material-submission-key.js";
import { useVkInsets } from "./use-vk-insets.js";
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
      .catch((error) => {
        bridgeInitialization = undefined;
        throw error;
      })
      .finally(() => clearTimeout(timeout));
  }
  return bridgeInitialization;
}

function App() {
  const insets = useVkInsets();
  const [launchParams] = useState(() => window.location.search.slice(1));
  const [insideVk] = useState(() => {
    const query = new URLSearchParams(launchParams);
    return query.has("vk_user_id") || query.has("sign") || bridge.isEmbedded();
  });
  const [legalPack, setLegalPack] = useState(null);
  const [legalOpen, setLegalOpen] = useState(false);
  const [decision, setDecision] = useState(null);
  const [declined, setDeclined] = useState(false);
  const [legalAttempt, setLegalAttempt] = useState(0);
  const [legalError, setLegalError] = useState("");
  const [authInfo, setAuthInfo] = useState({
    status: "checking",
    message: "Проверяем авторизацию...",
  });
  const [adminBusy, setAdminBusy] = useState(false);
  const [adminOpen, setAdminOpen] = useState(false);
  const [privacyOpen, setPrivacyOpen] = useState(false);
  const [supportOpen, setSupportOpen] = useState(false);
  const [authAttempt, setAuthAttempt] = useState(0);
  const [renewalToken, setRenewalToken] = useState(null);
  const activeToken = useRef(null);
  const [adminNotice, setAdminNotice] = useState("");
  const [cities, setCities] = useState([]);
  const [materials, setMaterials] = useState([]);
  const [catalog, setCatalog] = useState({ loading: true, error: "" });
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [submission, setSubmission] = useState("");
  const submitting = useRef(false);
  const materialSubmissions = useRef(new Map());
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

  const canBrowse = !insideVk || Boolean(authInfo.token);
  const showLegal = legalOpen || (insideVk && !authInfo.token);
  const requestApi = useCallback(async (path, options) => {
    try {
      return await fetchApi(path, options);
    } catch (error) {
      if (error.code === "CONSENT_UPDATED" && options?.token && options.token === activeToken.current) {
        activeToken.current = null;
        setRenewalToken(options.token);
        setDecision(null);
        setLegalPack(null);
        setLegalError("");
        setDeclined(false);
        setAdminOpen(false);
        setCatalog({ loading: true, error: "" });
        setAuthInfo({ status: "reaccept", message: "Документы обновились. Ознакомьтесь с новой редакцией." });
      }
      throw error;
    }
  }, []);

  useEffect(() => {
    if (!showLegal || legalPack) return;
    const controller = new AbortController();
    requestApi("/api/legal/documents", { signal: controller.signal }).then((pack) => {
      if (!controller.signal.aborted) setLegalPack(pack);
    }).catch((error) => {
      if (!controller.signal.aborted) setLegalError(error.message);
    });
    return () => controller.abort();
  }, [showLegal, legalPack, legalAttempt, requestApi]);

  useEffect(() => {
    if (!canBrowse) return;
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
  }, [loadAttempt, canBrowse, requestApi]);

  useEffect(() => {
    const controller = new AbortController();

    async function loginWithVK() {
      const params = new URLSearchParams(launchParams);
      if (!params.has("sign") || !params.has("vk_user_id")) {
        setAuthInfo({
          status: "outside-vk",
          message: "Откройте приложение через ВКонтакте для входа.",
        });
        return;
      }

      if (!decision) return;
      try {
        await initializeBridge();
        if (controller.signal.aborted) return;
        const signedParams = new URLSearchParams([...params].filter(([key]) => key === "sign" || key.startsWith("vk_")));
        const { token, user, expiresIn } = await fetchApi(renewalToken ? "/api/auth/reaccept" : "/api/auth/vk", {
          body: renewalToken ? { decision } : { launchParams: signedParams.toString(), decision },
          token: renewalToken,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (!token || !user || !Number.isSafeInteger(expiresIn) || expiresIn <= 0) {
          throw new Error("Сервер не вернул данные сессии.");
        }
        activeToken.current = token;
        setAuthInfo({ status: "authenticated", token, user, expiresAt: Date.now() + expiresIn * 1000 });
      } catch (error) {
        if (!controller.signal.aborted) {
          if (error.code === "CONSENT_REQUIRED" && error.status === 409) {
            setDecision(null);
            setLegalPack(null);
            setLegalError("");
          }
          setAuthInfo({
            status: "error", message: error.message || "Ошибка авторизации VK.",
            retryable: !error.status || error.status >= 500 || error.status === 429,
          });
        }
      }
    }

    loginWithVK();
    return () => controller.abort();
  }, [authAttempt, decision, launchParams, renewalToken]);

  const sessionToken = authInfo.token;
  useEffect(() => {
    if (!sessionToken) return;
    const controller = new AbortController();
    let checking = false;
    async function checkSession() {
      if (checking) return;
      checking = true;
      try {
        await requestApi("/api/me", { token: sessionToken, signal: controller.signal });
      } catch {
        // The shared request handler opens the new documents when the server reports a revision change.
      } finally {
        checking = false;
      }
    }
    const interval = setInterval(checkSession, 30_000);
    window.addEventListener("focus", checkSession);
    return () => {
      controller.abort();
      clearInterval(interval);
      window.removeEventListener("focus", checkSession);
    };
  }, [sessionToken, requestApi]);

  const { expiresAt } = authInfo;
  useEffect(() => {
    if (!expiresAt) return;
    const timer = setTimeout(() => {
      activeToken.current = null;
      setDecision(null);
      setAuthInfo(expiredSession);
    }, Math.max(0, expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [expiresAt]);

  const handleAdminAccess = useCallback((status) => {
    setAdminOpen(false);
    if (status === 401) {
      setAuthInfo((previous) => previous.status === "reaccept" ? previous : expiredSession);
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
  const canAdd = Boolean(authInfo.token) && !authInfo.user?.blocked && catalogReady;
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
      const delivery = kind === "material" ? await materialSubmissionKey(authInfo.user.vkUserId, body, materialSubmissions.current) : null;
      const data = await requestApi(path, { body, token: authInfo.token, idempotencyKey: delivery?.key });
      delivery?.clear();
      onSuccess(data);
    } catch (error) {
      if (error.status === 401 && error.code !== "CONSENT_UPDATED") {
        setAuthInfo(expiredSession);
      } else if (error.code === "USER_BLOCKED") {
        setAuthInfo((previous) => ({
          ...previous,
          user: { ...previous.user, blocked: true, isAdmin: false },
        }));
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
    if (!new FormData(event.currentTarget).has("publicationRightsConfirmed")) {
      setMaterialError("Подтвердите права на материал и основания для публикации сведений об авторе.");
      return;
    }

    const { cityId } = form;
    if (!cities.some((city) => city.id === cityId)) {
      setMaterialError("Выберите город.");
      return;
    }

    submit("/api/materials", { ...form, publicationRightsConfirmed: true }, "material", setMaterialError, (material) => {
      const { city_id: savedCityId, ...savedMaterial } = material;
      setMaterials((previous) => [{ ...savedMaterial, cityId: savedCityId },
        ...previous.filter(({ id }) => id !== savedMaterial.id)]);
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
    <div className="app" style={insets}>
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
          {authInfo.status === "checking" && decision ? <LoadingStatus>Проверяем авторизацию…</LoadingStatus> : (
          <span className="account-status" role="status">
            {authInfo.status === "authenticated" ? (
              <>
                ВКонтакте · ID {authInfo.user.vkUserId} ·{" "}
                {authInfo.user.blocked ? "Публикации и жалобы заблокированы"
                  : authInfo.user.isAdmin ? "Администратор" : "Педагог"}
              </>
            ) : (
              authInfo.status === "checking" ? "Ознакомьтесь с документами для входа." : authInfo.message
            )}
          </span>
          )}
          {authInfo.retryable && <button className="secondary-button" type="button" onClick={() => {
            setAuthInfo({ status: "checking" });
            setAuthAttempt((attempt) => attempt + 1);
          }}>Повторить вход</button>}
          <button type="button" className="secondary-button" aria-expanded={privacyOpen}
            aria-controls="privacy-section" onClick={() => {
              setPrivacyOpen(!privacyOpen);
              setSupportOpen(false);
            }}>
            Персональные данные
          </button>
          <button type="button" className="secondary-button" aria-expanded={supportOpen}
            aria-controls="support-section" onClick={() => {
              setSupportOpen(!supportOpen);
              setPrivacyOpen(false);
            }}>Помощь и поддержка</button>
          {canBrowse && <button type="button" className="secondary-button" aria-expanded={legalOpen}
            aria-controls="legal-section" onClick={() => setLegalOpen(!legalOpen)}>Правовые документы</button>}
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

      <div id="legal-section" className={showLegal ? "page privacy-region" : undefined} hidden={!showLegal}>
        {showLegal && <>
          <LegalPanel pack={legalPack} busy={Boolean(decision)} focusHeading={authInfo.status === "reaccept"}
            onAccept={insideVk && !authInfo.token && !declined && !decision ? (selected) => {
              setAuthInfo({ status: "checking" });
              setDecision(selected);
            } : undefined}
            onDecline={() => {
              setDeclined(true);
              setAuthInfo({ status: "declined", message: "Вы отказались. Вход и каталог внутри ВКонтакте недоступны." });
            }}
            onReview={declined ? () => setDeclined(false) : undefined} />
          {!legalPack && (legalError ? <>
            <p role="alert">{legalError}</p>
            <button type="button" className="secondary-button" onClick={() => {
              setLegalError("");
              setLegalAttempt((attempt) => attempt + 1);
            }}>Повторить загрузку документов</button>
          </> : <LoadingStatus>Загружаем документы…</LoadingStatus>)}
        </>}
      </div>
      <div id="privacy-section" className={privacyOpen ? "page privacy-region" : undefined} hidden={!privacyOpen}>
        {privacyOpen && <PrivacyPanel key={authInfo.token || "guest"} token={authInfo.token} requestApi={requestApi} onWithdraw={() => {
          activeToken.current = null;
          setRenewalToken(null);
          setDecision(null);
          setDeclined(true);
          setAdminOpen(false);
          setAuthInfo({ status: "declined", message: "Согласие отозвано. Вход возможен после нового открытия витрины через ВКонтакте." });
        }} onOpenSupport={() => {
          setPrivacyOpen(false);
          setSupportOpen(true);
        }} />}
      </div>
      <div id="support-section" className={supportOpen ? "page privacy-region" : undefined} hidden={!supportOpen}>
        {supportOpen && <SupportPanel onOpenPrivacy={() => {
          setSupportOpen(false);
          setPrivacyOpen(true);
        }} />}
      </div>

      {canBrowse && (adminOpen && authInfo.user?.isAdmin ? (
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

        {catalog.loading && <LoadingStatus>Загружаем города и материалы…</LoadingStatus>}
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

            <label className="publication-rights">
              <input type="checkbox" name="publicationRightsConfirmed" required disabled={writesDisabled} />
              Я подтверждаю, что имею необходимые права на размещение материала и законное основание для публикации сведений об авторе.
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
                const url = vkAwayUrl(item.url);
                return (
                  <article className="material-item" key={item.id}>
                    <span className="material-tag"><Icon name="pin" />{selectedCityRecord && placeLabel(selectedCityRecord)}</span>
                    <h3>{item.title}</h3>
                    <p className="material-description">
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
                    <ReportMaterial materialId={item.id} token={authInfo.token} blocked={authInfo.user?.blocked} requestApi={requestApi} />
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
      ))}
    </div>
  );
}

export default App;
