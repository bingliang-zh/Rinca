import { useEffect, useState } from 'react';
import {
  PageBody,
  SquareTabs,
} from '@hub/shared';
import { API_BASE, authHeaders } from './api';
import { useT } from './i18n/i18n';
import styles from './PricingPage.module.css';

type RateSet = { input: number; output: number; cacheRead: number; cacheWrite: number };
type TokenPrice = RateSet & {
  model: string;
  openrouter?: string;
  references?: Array<RateSet & { source: string }>;
};
type ImageTokenPrice = {
  inputText: number | null;
  cachedInputText: number | null;
  inputImage: number | null;
  cachedInputImage: number | null;
  outputText: number | null;
  outputImage: number | null;
};
type PricingCatalog = {
  currency: 'USD';
  tokenUnit: '1M tokens';
  llm: TokenPrice[];
  image: {
    models: string[];
    prices: Record<string, ImageTokenPrice | null>;
  };
  comfyui: { available: false; model: 'comfyui' };
};
type PricingTab = 'llm' | 'image' | 'comfyui';
const PRICING_TABS: PricingTab[] = ['llm', 'image', 'comfyui'];
function fmtRate(value: number): string {
  return `$${value.toFixed(4).replace(/0+$/, '').replace(/\.$/, '')}`;
}

export function formatTokenRate(value: number, freeLabel = 'Free'): string {
  return value === 0 ? freeLabel : fmtRate(value);
}

function formatImageTokenRate(value: number | null | undefined, unavailableLabel: string): string {
  return value == null ? unavailableLabel : fmtRate(value);
}

async function loadPricing(token: string): Promise<PricingCatalog> {
  const response = await fetch(`${API_BASE}/api/pricing`, {
    headers: authHeaders(token),
    cache: 'no-store',
  });
  if (!response.ok) throw new Error(`${response.status} ${await response.text()}`);
  return response.json() as Promise<PricingCatalog>;
}

function ModelTag({ row }: { row: TokenPrice }) {
  if (row.openrouter) {
    return (
      <a className={styles.modelTag} href={row.openrouter} target="_blank" rel="noreferrer">
        {row.model}
      </a>
    );
  }
  return <span className={styles.modelTag}>{row.model}</span>;
}

export function PricingPage({ token }: { token: string }) {
  const t = useT();
  const [catalog, setCatalog] = useState<PricingCatalog | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<PricingTab>('llm');

  useEffect(() => {
    let cancelled = false;
    loadPricing(token).then((value) => {
      if (!cancelled) setCatalog(value);
    }).catch((err) => {
      if (!cancelled) setError(err?.message ?? String(err));
    });
    return () => { cancelled = true; };
  }, [token]);

  return (
    <>
      <SquareTabs
        idPrefix="pricing"
        tabs={PRICING_TABS.map((value) => ({ value, label: t(`pricing.tab.${value}`) }))}
        value={tab}
        onChange={(next) => setTab(next as PricingTab)}
        ariaLabel={t('pricing.tabs.label')}
      />
      <PageBody isDocument={true}>
        <div className={styles['pricing-page']}>
          {error && <div className="error-box">{error}</div>}
          {!catalog && !error && <p className={styles['pricing-loading']}>{t('common.loading')}</p>}
          {catalog && tab === 'llm' && (
            <section className={styles['pricing-section']}>
              <header className={styles['pricing-section-header']}>
                <div>
                  <h2>{t('pricing.llm.title')}</h2>
                  <p>{t('pricing.referenceRule')}</p>
                  <p>{t('pricing.llm.subtitle')}</p>
                  <p>{t('pricing.deepseek.note')} <a href="https://api-docs.deepseek.com/quick_start/pricing/" target="_blank" rel="noreferrer">{t('pricing.deepseek.link')}</a></p>
                </div>
                <span className={styles['pricing-unit']}>{catalog.tokenUnit}</span>
              </header>
              <div className={styles['pricing-table-wrap']}>
                <table className={styles['pricing-table']}>
                  <thead><tr>
                    <th>{t('pricing.col.model')}</th>
                    <th>{t('pricing.col.input')}</th>
                    <th>{t('pricing.col.output')}</th>
                    <th>{t('pricing.col.cacheRead')}</th>
                    <th>{t('pricing.col.cacheWrite')}</th>
                  </tr></thead>
                  <tbody>{catalog.llm.map((row) => (
                    <ModelRow key={row.model} row={row} />
                  ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
          {catalog && tab === 'image' && (
            <section className={styles['pricing-section']}>
              <header className={styles['pricing-section-header']}>
                <div>
                  <h2>{t('pricing.image.title')}</h2>
                  <p>{t('pricing.image.subtitle')}</p>
                </div>
                <span className={styles['pricing-unit']}>
                  {t('pricing.image.unit', {
                    unit: catalog.tokenUnit === '1M tokens' ? t('pricing.image.unitValue') : catalog.tokenUnit,
                  })}
                </span>
              </header>
              <div className={styles['pricing-table-wrap']}>
                <table className={styles['pricing-table']}>
                  <thead><tr>
                    <th>{t('pricing.col.model')}</th>
                    <th>{t('pricing.col.inputText')}</th>
                    <th>{t('pricing.col.cachedInputText')}</th>
                    <th>{t('pricing.col.inputImage')}</th>
                    <th>{t('pricing.col.cachedInputImage')}</th>
                    <th>{t('pricing.col.outputText')}</th>
                    <th>{t('pricing.col.outputImage')}</th>
                  </tr></thead>
                  <tbody>
                    {catalog.image.models.map((model) => {
                      const prices = catalog.image.prices[model];
                      const unavailable = t('pricing.image.unavailable');
                      return (
                        <tr key={model}>
                          <td><span className={styles.modelTag}>{model}</span></td>
                          <td>{formatImageTokenRate(prices?.inputText, unavailable)}</td>
                          <td>{formatImageTokenRate(prices?.cachedInputText, unavailable)}</td>
                          <td>{formatImageTokenRate(prices?.inputImage, unavailable)}</td>
                          <td>{formatImageTokenRate(prices?.cachedInputImage, unavailable)}</td>
                          <td>{formatImageTokenRate(prices?.outputText, unavailable)}</td>
                          <td>{formatImageTokenRate(prices?.outputImage, unavailable)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <p className={styles['pricing-note']}>{t('pricing.image.note')}</p>
            </section>
          )}
          {catalog && tab === 'comfyui' && (
            <section className={`${styles['pricing-section']} ${styles['pricing-section-unavailable']}`}>
              <header className={styles['pricing-section-header']}>
                <div>
                  <h2>{t('pricing.comfyui.title')}</h2>
                  <p>{t('pricing.comfyui.subtitle')}</p>
                </div>
                <span className={styles['pricing-na']}>N/A</span>
              </header>
              <p className={styles['pricing-note']}>{t('pricing.comfyui.note')}</p>
            </section>
          )}
        </div>
      </PageBody>
    </>
  );
}

function ModelRow({ row }: { row: TokenPrice }) {
  const t = useT();
  const freeLabel = t('pricing.free');
  const source = row.references?.[0]?.source;
  return (
    <tr>
      <td>
        <ModelTag row={row} />
        {source && (
          <span className={styles['pricing-ref-inline']}>
            {t('pricing.time.reference', { source })}
          </span>
        )}
      </td>
      <td>{formatTokenRate(row.input, freeLabel)}</td>
      <td>{formatTokenRate(row.output, freeLabel)}</td>
      <td>{formatTokenRate(row.cacheRead, freeLabel)}</td>
      <td>{formatTokenRate(row.cacheWrite, freeLabel)}</td>
    </tr>
  );
}
