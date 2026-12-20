import { useEffect, useState } from 'react';
import adminUI from '../adminUI.module.css';
import { PageBody } from '@hub/shared';
import { api, type PricingCatalog as PricingCatalogData } from '../api';
import styles from './PricingCatalog.module.css';

type TokenRow = PricingCatalogData['llm'][number];

function fmtRate(value: number): string {
  return `$${value.toFixed(4).replace(/0+$/, '').replace(/\.$/, '')}`;
}

function formatTokenRate(value: number): string {
  return value === 0 ? 'Free' : fmtRate(value);
}

function formatImageTokenRate(value: number | null | undefined): string {
  return value == null ? 'N/A' : fmtRate(value);
}

function ModelTag({ row }: { row: TokenRow }) {
  if (row.openrouter) {
    return (
      <a className={styles.modelTag} href={row.openrouter} target="_blank" rel="noreferrer">
        {row.model}
      </a>
    );
  }
  return <span className={styles.modelTag}>{row.model}</span>;
}

export function PricingCatalog() {
  const [catalog, setCatalog] = useState<PricingCatalogData | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    void api.pricing().then((value) => {
      if (active) setCatalog(value);
    }).catch((err: Error) => {
      if (active) setError(err.message ?? String(err));
    });
    return () => { active = false; };
  }, []);
  return (
    <PageBody isDocument={false}>
      <div className={styles['pricing-page']}>
        {error && <div className="error-box">{error}</div>}
        {!catalog && !error && <p className={styles['pricing-loading']}>Loading…</p>}
        {catalog && (
          <section className={styles['pricing-section']}>
            <header className={`${adminUI.sectionHeaderBase} ${adminUI.sectionHeader} ${styles['pricing-section-header']}`}>
              <div>
                <h2>LLM token pricing</h2>
                <p className={adminUI.sectionCaption}>
                  Billed rates follow each provider&apos;s official per-token pricing. Reference prices cite the public listing named in the row.
                </p>
                <p className={adminUI.sectionCaption}>
                  Applied per 1 million recorded tokens. Cache reads and writes use their own rates. Usage estimates bill against this exact-match table; unlisted models count as $0.
                </p>
                <p className={adminUI.sectionCaption}>
                  DeepSeek rows use the current flat official rates.{' '}
                  <a href="https://api-docs.deepseek.com/quick_start/pricing/" target="_blank" rel="noreferrer">Official DeepSeek pricing</a>
                </p>
              </div>
              <span className={styles['pricing-unit']}>{catalog.tokenUnit}</span>
            </header>
            <div className={styles['pricing-table-wrap']}>
              <table className={styles['pricing-table']}>
                <thead><tr>
                  <th>Model</th>
                  <th>Input / 1M</th>
                  <th>Output / 1M</th>
                  <th>Cache read</th>
                  <th>Cache write</th>
                </tr></thead>
                <tbody>{catalog.llm.map((row) => (
                  <tr key={row.model}>
                    <td>
                      <ModelTag row={row} />
                      {row.references?.[0] && (
                        <span className={styles['pricing-ref-inline']}>
                          {`${row.references[0].source} (reference)`}
                        </span>
                      )}
                    </td>
                    <td>{formatTokenRate(row.input)}</td>
                    <td>{formatTokenRate(row.output)}</td>
                    <td>{formatTokenRate(row.cacheRead)}</td>
                    <td>{formatTokenRate(row.cacheWrite)}</td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
          </section>
        )}
        {catalog && catalog.image.models.length > 0 && (
          <section className={styles['pricing-section']}>
            <header className={`${adminUI.sectionHeaderBase} ${adminUI.sectionHeader} ${styles['pricing-section-header']}`}>
              <div>
                <h2>Image token pricing</h2>
                <p className={adminUI.sectionCaption}>Per-model rates for text and image input and output tokens.</p>
              </div>
              <span className={styles['pricing-unit']}>USD / {catalog.tokenUnit === '1M tokens' ? '1M tokens' : catalog.tokenUnit}</span>
            </header>
            <div className={styles['pricing-table-wrap']}>
              <table className={styles['pricing-table']}>
                <thead><tr>
                  <th>Model</th>
                  <th>Input text</th>
                  <th>Cached input text</th>
                  <th>Input image</th>
                  <th>Cached input image</th>
                  <th>Output text</th>
                  <th>Output image</th>
                </tr></thead>
                <tbody>
                  {catalog.image.models.map((model) => {
                    const prices = catalog.image.prices[model];
                    return (
                      <tr key={model}>
                        <td><span className={styles.modelTag}>{model}</span></td>
                        <td>{formatImageTokenRate(prices?.inputText)}</td>
                        <td>{formatImageTokenRate(prices?.cachedInputText)}</td>
                        <td>{formatImageTokenRate(prices?.inputImage)}</td>
                        <td>{formatImageTokenRate(prices?.cachedInputImage)}</td>
                        <td>{formatImageTokenRate(prices?.outputText)}</td>
                        <td>{formatImageTokenRate(prices?.outputImage)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className={styles['pricing-note']}>Rates are Azure global prices in USD per 1M modality tokens. Unknown models and unavailable prices remain unavailable.</p>
          </section>
        )}
      </div>
    </PageBody>
  );
}
