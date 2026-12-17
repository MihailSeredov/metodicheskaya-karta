import { useEffect, useId, useState } from "react";
import LoadingStatus from "./LoadingStatus.jsx";

export default function PlaceSearch({ requestApi, token, disabled, onSelect }) {
  const id = useId();
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [reply, setReply] = useState(null);
  const term = query.trim();
  const visible = open && !disabled && term.length >= 2;
  const current = reply?.term === term ? reply : null;
  const options = current?.options || [];
  const expanded = visible && options.length > 0;

  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    const delay = setTimeout(async () => {
      try {
        const options = await requestApi("/api/places?q=" + encodeURIComponent(term), {
          token, signal: controller.signal,
        });
        if (!controller.signal.aborted) setReply({ term, options });
      } catch (error) {
        if (!controller.signal.aborted) setReply({ term, error: error.message });
      }
    }, 275);
    return () => {
      clearTimeout(delay);
      controller.abort();
    };
  }, [term, visible, token, requestApi]);

  function choose(place) {
    setQuery("");
    setReply(null);
    setOpen(false);
    setActive(-1);
    onSelect(place);
  }

  return (
    <div className="place-search">
      <label htmlFor={id}>Населённый пункт</label>
      <input
        id={id}
        className="search-input"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={expanded}
        aria-controls={expanded ? id + "-list" : undefined}
        aria-activedescendant={expanded && active >= 0 ? id + "-" + active : undefined}
        autoComplete="off"
        maxLength={100}
        placeholder="Например, Челябинск"
        value={query}
        disabled={disabled}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onChange={(event) => {
          setQuery(event.target.value);
          setOpen(true);
          setActive(-1);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            setOpen(false);
            return;
          }
          if (event.key === "Enter" && visible) {
            event.preventDefault();
            if (options[active]) choose(options[active]);
          }
          if (expanded && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
            event.preventDefault();
            const next = event.key === "ArrowDown"
              ? (active + 1) % options.length
              : (active < 0 ? options.length - 1 : (active - 1 + options.length) % options.length);
            setActive(next);
            document.getElementById(id + "-" + next)?.scrollIntoView({ block: "nearest" });
          }
        }}
      />
      {visible && !current && <LoadingStatus>Ищем населённые пункты…</LoadingStatus>}
      {visible && current?.error && <p role="alert">{current.error}</p>}
      {visible && current?.options?.length === 0 && <p role="status">Ничего не найдено.</p>}
      {expanded && (
        <ul id={id + "-list"} className="place-options" role="listbox" aria-label="Найденные населённые пункты">
          {options.map((place, index) => (
            <li id={id + "-" + index} key={place.id} role="option" aria-selected={index === active}
              onMouseDown={(event) => event.preventDefault()} onClick={() => choose(place)}>
              <strong>{place.name}</strong>
              <small>{[place.region, place.district].filter(Boolean).join(" · ")}</small>
            </li>
          ))}
        </ul>
      )}
      <small className="place-credit">Данные <a href="https://www.geonames.org/" target="_blank" rel="noreferrer">GeoNames</a> · <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noreferrer">CC BY 4.0</a></small>
    </div>
  );
}
