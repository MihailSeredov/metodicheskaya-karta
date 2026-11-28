const paths = {
  book: "M12 6c-2.5-2-5.5-2.5-9-2v14c3.5-.5 6.5 0 9 2 2.5-2 5.5-2.5 9-2V4c-3.5-.5-6.5 0-9 2Zm0 0v14",
  pin: "M19 10c0 5-7 10-7 10s-7-5-7-10a7 7 0 1 1 14 0ZM12 12a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z",
  notebook: "M6 4h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6V4ZM4 8h4M4 12h4M4 16h4m3-7h5m-5 4h5",
};

export default function Icon({ name }) {
  return (
    <svg className="ui-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"
      fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d={paths[name]} />
    </svg>
  );
}
