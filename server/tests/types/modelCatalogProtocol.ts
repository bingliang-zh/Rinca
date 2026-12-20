import type { Model } from 'openai/resources/models';
import type { PageResponse } from 'openai/core/pagination';
import { publicModelList } from '../../src/modelCatalogProtocol';
const compatible: PageResponse<Model> = publicModelList([]);
// @ts-expect-error Standard metadata is required, not silently optional.
const incomplete: Model = { id: 'example', object: 'model' };
// @ts-expect-error The standard creation timestamp must be numeric.
const invalid: Model = { id: 'example', object: 'model', created: 'unknown', owned_by: 'azure' };
