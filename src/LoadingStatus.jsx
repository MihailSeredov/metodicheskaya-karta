export default function LoadingStatus({ children }) {
  return <span className="loading-status" role="status"><span className="loading-spinner" aria-hidden="true" />{children}</span>;
}
