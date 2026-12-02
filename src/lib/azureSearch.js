const searchEndpoint = process.env.AZURE_SEARCH_ENDPOINT;
const searchIndexName = process.env.AZURE_SEARCH_INDEX_NAME;
const searchChunkIndexName = process.env.AZURE_SEARCH_CHUNK_INDEX_NAME;
const searchAdminKey = process.env.AZURE_SEARCH_ADMIN_KEY;
const SEARCH_API_VERSION = '2024-07-01';

function getRequiredSearchWriteConfig() {
  if (!searchEndpoint) {
    throw new Error('Azure Search endpoint env var is not configured');
  }

  if (!searchIndexName) {
    throw new Error('Azure Search index name env var is not configured');
  }

  if (!searchAdminKey) {
    throw new Error('Azure Search admin key env var is not configured');
  }

  return {
    endpoint: searchEndpoint.replace(/\/$/, ''),
    indexName: searchIndexName,
    adminKey: searchAdminKey,
  };
}

function encodeSearchKey(value) {
  const normalizedValue = String(value ?? '');

  if (!normalizedValue) {
    return '';
  }

  const base64Value = Buffer.from(normalizedValue, 'utf8').toString('base64');
  let endPosition = base64Value.length;

  while (endPosition > 0 && base64Value[endPosition - 1] === '=') {
    endPosition -= 1;
  }

  const encodedCharacters = new Array(endPosition + 1);
  encodedCharacters[endPosition] = String(base64Value.length - endPosition);

  for (let index = 0; index < endPosition; index += 1) {
    const currentCharacter = base64Value[index];

    if (currentCharacter === '+') {
      encodedCharacters[index] = '-';
    } else if (currentCharacter === '/') {
      encodedCharacters[index] = '_';
    } else {
      encodedCharacters[index] = currentCharacter;
    }
  }

  return encodedCharacters.join('');
}

function chunkValues(values, chunkSize) {
  const chunks = [];

  for (let startIndex = 0; startIndex < values.length; startIndex += chunkSize) {
    chunks.push(values.slice(startIndex, startIndex + chunkSize));
  }

  return chunks;
}

function buildTreeNodeSearchDocumentId(treeId, nodeId) {
  return `node-${treeId}-${nodeId}`;
}

function buildAttachmentSearchDocumentId(blobUrl) {
  const normalizedBlobUrl = String(blobUrl ?? '').trim();

  if (!normalizedBlobUrl) {
    return null;
  }

  return encodeSearchKey(normalizedBlobUrl);
}

function getSourceDocumentId(documentId) {
  if (documentId.startsWith('node-')) {
    return documentId;
  }
  const decoded = Buffer.from(documentId.slice(0, -1).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
  if (!decoded || encodeSearchKey(decoded) !== documentId) {
    throw new Error('Invalid attachment search document ID during chunk purge');
  }
  return decoded;
}

async function deleteSearchChunks(config, documentIds) {
  if (!searchChunkIndexName) {
    throw new Error('Azure Search chunk index name env var is not configured');
  }
  let deletedChunkCount = 0;
  for (const batch of chunkValues(documentIds.map(getSourceDocumentId), 25)) {
    const sourceFilter = batch.map((id) => `sourceDocumentId eq '${String(id).replace(/'/g, "''")}'`).join(' or ');
    let cursor = '';
    while (true) {
      const response = await fetch(
        `${config.endpoint}/indexes/${encodeURIComponent(searchChunkIndexName)}/docs/search?api-version=${SEARCH_API_VERSION}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'api-key': config.adminKey },
          body: JSON.stringify({
            search: '*', top: 500, select: 'chunkId,sourceDocumentId', orderby: 'chunkId asc',
            filter: `(${sourceFilter})${cursor ? ` and chunkId gt '${String(cursor).replace(/'/g, "''")}'` : ''}`,
          }),
        },
      );
      if (!response.ok) {
        throw new Error(`Azure Search chunk purge lookup failed (${response.status}): ${await response.text()}`);
      }
      const payload = await response.json();
      if (!Array.isArray(payload.value)) {
        throw new Error('Azure Search chunk purge lookup returned an invalid response');
      }
      if (payload.value.length === 0) break;
      for (const chunk of payload.value) {
        if (!chunk.chunkId || (cursor && chunk.chunkId <= cursor) || !batch.includes(chunk.sourceDocumentId)) {
          throw new Error('Azure Search chunk purge returned an unexpected source identity');
        }
      }
      const ids = payload.value.map((chunk) => chunk.chunkId);
      const deletion = await fetch(
        `${config.endpoint}/indexes/${encodeURIComponent(searchChunkIndexName)}/docs/index?api-version=${SEARCH_API_VERSION}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'api-key': config.adminKey },
          body: JSON.stringify({ value: ids.map((chunkId) => ({ '@search.action': 'delete', chunkId })) }),
        },
      );
      if (!deletion.ok) {
        throw new Error(`Azure Search chunk delete failed (${deletion.status}): ${await deletion.text()}`);
      }
      const result = await deletion.json();
      if (!Array.isArray(result.value) || result.value.length !== ids.length
        || new Set(result.value.map((entry) => entry.key)).size !== ids.length
        || result.value.some((entry) => entry.status !== true || !ids.includes(entry.key))) {
        throw new Error('Azure Search rejected chunk purge operations');
      }
      deletedChunkCount += ids.length;
      cursor = ids.at(-1);
    }
  }
  return deletedChunkCount;
}

async function deleteSearchDocumentsById(documentIds) {
  const normalizedIds = Array.from(new Set(
    (Array.isArray(documentIds) ? documentIds : [])
      .map((value) => String(value ?? '').trim())
      .filter(Boolean),
  ));

  if (normalizedIds.length === 0) {
    return {
      deletedDocumentCount: 0,
      batchCount: 0,
    };
  }

  const config = getRequiredSearchWriteConfig();
  const deletedChunkCount = await deleteSearchChunks(config, normalizedIds);
  const batches = chunkValues(normalizedIds, 500);
  const failures = [];

  for (const batch of batches) {
    const response = await fetch(
      `${config.endpoint}/indexes/${encodeURIComponent(config.indexName)}/docs/index?api-version=${SEARCH_API_VERSION}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'api-key': config.adminKey,
        },
        body: JSON.stringify({
          value: batch.map((id) => ({
            '@search.action': 'delete',
            id,
          })),
        }),
      },
    );

    if (!response.ok) {
      const errorText = (await response.text()).trim();
      throw new Error(`Azure Search document delete failed (${response.status}): ${errorText || 'No error details were returned.'}`);
    }

    const payload = await response.json();
    if (!Array.isArray(payload.value) || payload.value.length !== batch.length
      || new Set(payload.value.map((result) => result.key)).size !== batch.length
      || payload.value.some((result) => !batch.includes(result.key))) {
      throw new Error('Azure Search document delete returned an invalid response');
    }
    const results = payload.value;

    results.forEach((result) => {
      const succeeded = result?.status === true && Number(result?.statusCode ?? 200) < 400;

      if (!succeeded) {
        failures.push({
          key: String(result?.key ?? ''),
          statusCode: Number(result?.statusCode ?? 0),
          errorMessage: String(result?.errorMessage ?? '').trim(),
        });
      }
    });
  }

  if (failures.length > 0) {
    const summary = failures
      .slice(0, 5)
      .map((failure) => `${failure.key || '<unknown>'} (${failure.statusCode || 'unknown'}${failure.errorMessage ? `: ${failure.errorMessage}` : ''})`)
      .join(', ');
    throw new Error(`Azure Search rejected ${failures.length} purge document delete operation(s): ${summary}`);
  }

  return {
    deletedDocumentCount: normalizedIds.length,
    batchCount: batches.length,
    deletedChunkCount,
  };
}

module.exports = {
  buildAttachmentSearchDocumentId,
  buildTreeNodeSearchDocumentId,
  deleteSearchDocumentsById,
};