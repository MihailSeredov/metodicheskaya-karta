import { useEffect, useRef } from "react";

const configuredSupport = import.meta.env.VITE_PRIVACY_SUPPORT_URL?.trim();
const candidate = configuredSupport && URL.canParse(configuredSupport) ? new URL(configuredSupport) : null;
const supportUrl = candidate?.protocol === "https:" && !candidate.username && !candidate.password ? candidate.href : null;

export default function SupportPanel({ onOpenPrivacy }) {
  const heading = useRef(null);
  useEffect(() => heading.current?.focus(), []);
  return (
    <section className="material-item privacy-panel" aria-labelledby="support-title">
      <h2 id="support-title" ref={heading} tabIndex={-1}>Помощь и поддержка</h2>
      {supportUrl && (
        <p><a href={supportUrl} target="_blank" rel="noopener noreferrer">Связаться с поддержкой витрины</a></p>
      )}
      <p>Телефон <a href="tel:+79269612585">+7 926 961-25-85</a></p>
      <p>Почта <a href="mailto:info@stolitsa.me">info@stolitsa.me</a></p>
      <p>Здесь можно получить помощь с входом, публикациями и обращениями по персональным данным.</p>
      <button type="button" className="secondary-button" onClick={onOpenPrivacy}>Перейти к персональным данным</button>
    </section>
  );
}
