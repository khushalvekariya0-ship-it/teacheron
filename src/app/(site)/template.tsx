/**
 * Re-mounts on every navigation, so each public page fades in the same way. A CSS animation (globals.css,
 * .page-fade): it starts with the first paint, while a script-driven fade kept the page blank until the
 * scripts had loaded. Opacity only: a transform here would break `position: fixed` bars inside pages.
 */
export default function SiteTemplate({ children }: { children: React.ReactNode }) {
  return <div className="page-fade">{children}</div>;
}
