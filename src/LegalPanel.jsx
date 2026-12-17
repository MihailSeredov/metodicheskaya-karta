import { useEffect, useRef, useState } from "react";

const labels = {
  agreement: ["Пользовательское соглашение", "Принимаю пользовательское соглашение"],
  privacy: ["Политика конфиденциальности", "Ознакомился с политикой конфиденциальности и принимаю её"],
  consent: ["Согласие на обработку персональных данных", "Даю согласие на обработку персональных данных"],
};
function legalText(text) {
  return text.split(/(\+7 926 961-25-85|info@stolitsa\.me)/).map((part, index) => {
    if (part === "+7 926 961-25-85") return <a key={index} href="tel:+79269612585">{part}</a>;
    if (part === "info@stolitsa.me") return <a key={index} href="mailto:info@stolitsa.me">{part}</a>;
    return part;
  });
}

function Decisions({ pack, busy, onAccept, onDecline }) {
  const [choices, setChoices] = useState({});
  return (
    <form onSubmit={(event) => {
      event.preventDefault();
      if (choices.ageConfirmed && pack.documents.every(({ key }) => choices[key])) {
        onAccept({ ...choices, documentSetId: pack.id });
      }
    }}>
      <fieldset disabled={busy} className="legal-decisions">
        <legend>Ваше решение</legend>
        <label>
          <input type="checkbox" required checked={Boolean(choices.ageConfirmed)}
            onChange={(event) => setChoices({ ...choices, ageConfirmed: event.target.checked })} />
          Мне исполнилось {pack.minimumAge} лет
        </label>
        {pack.documents.map(({ key }) => (
          <label key={key}>
            <input type="checkbox" required checked={Boolean(choices[key])}
              onChange={(event) => setChoices({ ...choices, [key]: event.target.checked })} />
            {labels[key][1]}
          </label>
        ))}
        <div className="admin-actions">
          <button type="submit" className="primary-button">Подтвердить и войти</button>
          <button type="button" className="secondary-button" onClick={onDecline}>Отказаться</button>
        </div>
      </fieldset>
    </form>
  );
}

export default function LegalPanel({ pack, busy, onAccept, onDecline, onReview, focusHeading }) {
  const heading = useRef(null);
  useEffect(() => {
    if (focusHeading) heading.current?.focus();
  }, [focusHeading]);
  return (
    <section className="material-item legal-panel" aria-labelledby="legal-title">
      <h2 id="legal-title" ref={heading} tabIndex={-1}>Правовые документы</h2>
      {pack?.documents.map(({ key, version, text }) => (
        <details key={key}>
          <summary>{labels[key][0]} · {version}</summary>
          <p className="material-description">{legalText(text)}</p>
        </details>
      ))}
      {pack && onAccept && <Decisions key={pack.id} {...{ pack, busy, onAccept, onDecline }} />}
      {onReview && <button className="secondary-button" type="button" onClick={onReview}>Рассмотреть документы заново</button>}
    </section>
  );
}
