import type { Model } from 'openai/resources/models';
import type { PageResponse } from 'openai/core/pagination';
import type { ProviderModel } from './providerCatalog';

/** OpenAI's public model contract plus Hub routing and capability metadata. */
export interface PublicProviderModel extends Model, ProviderModel {}
export interface PublicModelList extends PageResponse<PublicProviderModel> {
  object: 'list';
}

/** Normalize incomplete provider discovery records at the public API boundary. */
export function publicModelList(rows: readonly ProviderModel[]): PublicModelList {
  return {
    object: 'list' as const,
    data: rows.map(row => {
      const model = {
        ...row,
        // Zero explicitly means unknown, not the time the Hub discovered the model.
        created: typeof row.created === 'number' && Number.isSafeInteger(row.created) && row.created >= 0
          ? row.created : 0,
        // With no declared owner, identify the serving provider instead of guessing an author.
        owned_by: typeof row.owned_by === 'string' && row.owned_by.trim() ? row.owned_by : row.provider,
      } satisfies PublicProviderModel;
      // Internal symbol metadata remains available to routing consumers, never JSON clients.
      for (const symbol of Object.getOwnPropertySymbols(row)) {
        Object.defineProperty(model, symbol, Object.getOwnPropertyDescriptor(row, symbol)!);
      }
      return model;
    }),
  } satisfies PageResponse<Model>;
}
