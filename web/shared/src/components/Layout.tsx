import { useEffect, useState, type ReactNode } from 'react';
import { NavLink, useLocation, type NavLinkRenderProps } from 'react-router-dom';
import styles from './Layout.module.css';

export interface NavItem {
  to: string;
  label: string;
  glyph: string;
  children?: NavItem[];
}

export interface LayoutProps {
  /** Brand text shown in the sidebar header. */
  brand: string;
  /** Sidebar navigation entries. */
  nav: NavItem[];
  /** Title shown left of the topbar. */
  title: string;
  /** Optional small tag next to the title (e.g. "ADMIN"). */
  areaTag?: string;
  /** Small element rendered right of the title/tag (e.g. a page-load indicator). */
  titleRight?: ReactNode;
  /** Product version shown in the shared shell. */
  version?: string;
  /** Custom buttons rendered in the topbar's right side. */
  topbarRight?: ReactNode;
  /** localStorage key for collapse state, kept distinct per app. */
  collapseKey: string;
  labels?: { expandSidebar: string; collapseSidebar: string; openMenu: string; closeMenu: string; expandSection: string; collapseSection: string; version: string };
  children: ReactNode;
}

function useIsMobile(): boolean {
  const query = '(max-width: 768px)';
  const [match, setMatch] = useState<boolean>(() =>
    typeof window !== 'undefined' ? window.matchMedia(query).matches : false,
  );
  useEffect(() => {
    const mql = window.matchMedia(query);
    const onChange = (e: MediaQueryListEvent) => setMatch(e.matches);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);
  return match;
}

export function Layout({ brand, nav, title, areaTag, titleRight, version, topbarRight, collapseKey, labels, children }: LayoutProps) {
  const copy = labels ?? { expandSidebar: 'Expand sidebar', collapseSidebar: 'Collapse sidebar', openMenu: 'Open menu', closeMenu: 'Close menu', expandSection: 'Expand section', collapseSection: 'Collapse section', version: 'Version' };
  const isMobile = useIsMobile();
  const [collapsed, setCollapsed] = useState<boolean>(() => localStorage.getItem(collapseKey) === '1');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const loc = useLocation();
  // Nav groups start open; a stored choice wins, and arriving at a child page
  // reveals its group so the active entry is never hidden.
  const groupKey = `${collapseKey}:group`;
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>(() => {
    try { return JSON.parse(localStorage.getItem(groupKey) ?? '{}') as Record<string, boolean>; }
    catch { return {}; }
  });

  useEffect(() => { localStorage.setItem(collapseKey, collapsed ? '1' : '0'); }, [collapsed, collapseKey]);
  useEffect(() => { localStorage.setItem(groupKey, JSON.stringify(openGroups)); }, [openGroups, groupKey]);
  useEffect(() => {
    const hit = nav.find((n) => n.children?.some((c) => loc.pathname === c.to || loc.pathname.startsWith(`${c.to}/`)));
    if (hit) setOpenGroups((prev) => (prev[hit.to] === true ? prev : { ...prev, [hit.to]: true }));
  }, [loc.pathname, nav]);
  useEffect(() => { setDrawerOpen(false); }, [loc.pathname]);
  useEffect(() => {
    if (!isMobile || !drawerOpen) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = prev; };
  }, [isMobile, drawerOpen]);

  // A collapsed rail shows glyphs only, so its children stay visible as glyphs
  // and need no disclosure. The mobile drawer always shows labels, so it keeps
  // both the disclosure and the stored state.
  const railCollapsed = !isMobile && collapsed;
  const cls = [
    styles.layout,
    isMobile ? styles.mobile : '',
    railCollapsed ? styles.collapsed : '',
    isMobile && drawerOpen ? styles.mobileOpen : '',
  ].filter(Boolean).join(' ');

  return (
    <div className={cls} data-layout="shared">
      {isMobile && drawerOpen && (
        <div className={styles.sidebarBackdrop} onClick={() => setDrawerOpen(false)} />
      )}
      <aside className={styles.sidebar} data-sidebar="shared">
        <div className={styles.brand} data-sidebar-brand="">
          <span className={styles.brandMark}>▮</span>
          <span className={styles.brandText}>{brand}</span>
          {!isMobile && (
            <button
              type="button"
              className={styles.brandCollapse}
              onClick={() => setCollapsed((v) => !v)}
              data-tooltip={collapsed ? copy.expandSidebar : copy.collapseSidebar}
              aria-label={collapsed ? copy.expandSidebar : copy.collapseSidebar}
            >
              {collapsed ? '›' : '‹'}
            </button>
          )}
          {isMobile && (
            <button
              type="button"
              className={styles.brandCollapse}
              onClick={() => setDrawerOpen(false)}
              data-tooltip={copy.closeMenu}
              aria-label={copy.closeMenu}
            >
              ✕
            </button>
          )}
        </div>
        <nav className={styles.sideNav} data-side-nav="">
          {nav.map((n) => {
            const hasChildren = !!n.children?.length;
            const open = !hasChildren || openGroups[n.to] !== false;
            const showChildren = hasChildren && (open || railCollapsed);
            return (
            <div className={styles.sideNavGroup} key={n.to}>
              <div className={styles.sideGroupRow}>
                <NavLink
                  to={n.to}
                  data-tooltip={n.label}
                  aria-label={n.label}
                  className={({ isActive }: NavLinkRenderProps) => `${styles.sideLink} ${isActive ? styles.active : ''}`}
                >
                  <span className={styles.sideGlyph}>{n.glyph}</span>
                  <span className={styles.sideLabel}>{n.label}</span>
                </NavLink>
                {hasChildren && !railCollapsed && (
                  <button
                    type="button"
                    className={styles.sideGroupToggle}
                    onClick={() => setOpenGroups((prev) => ({ ...prev, [n.to]: openGroups[n.to] === false }))}
                    aria-expanded={open}
                    data-tooltip={open ? copy.collapseSection : copy.expandSection}
                    aria-label={open ? copy.collapseSection : copy.expandSection}
                  >
                    {open ? '▾' : '▸'}
                  </button>
                )}
              </div>
              {n.children && showChildren && (
                <div className={styles.sideSubnav}>
                  {n.children.map((child) => (
                    <NavLink
                      key={child.to}
                      to={child.to}
                      data-tooltip={child.label}
                      aria-label={child.label}
                      className={({ isActive }: NavLinkRenderProps) => `${styles.sideLink} ${isActive ? styles.active : ''}`}
                    >
                      <span className={styles.sideGlyph}>{child.glyph}</span>
                      <span className={styles.sideLabel}>{child.label}</span>
                    </NavLink>
                  ))}
                </div>
              )}
            </div>
            );
          })}
        </nav>
        {version && (
          <div className={styles.sidebarVersion} data-sidebar-version="" data-tooltip={`${copy.version} ${version}`}>
            <span className={styles.sidebarVersionLabel}>VER</span>
            <span className={styles.sidebarVersionValue}>v{version}</span>
          </div>
        )}
      </aside>
      <main className={styles.content}>
        <header className={styles.topbar} data-topbar="">
          <div className={styles.topbarTitle} data-topbar-title>
            {isMobile && (
              <button
                type="button"
                className={styles.topbarBurger}
                onClick={() => setDrawerOpen(true)}
                aria-label={copy.openMenu}
              >
                ☰
              </button>
            )}
            <h1>{title}</h1>
            {areaTag && <span className={styles.areaTag}>{areaTag}</span>}
            {titleRight}
          </div>
          {topbarRight && <div className={styles.topbarActions} data-topbar-actions>{topbarRight}</div>}
        </header>
        {children}
      </main>
    </div>
  );
}
