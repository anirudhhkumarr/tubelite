export function buildBrowsePayload({ browseId = 'FEwhat_to_watch', continuationToken = null, region = 'US', clientType = 'WEB' } = {}) {
  const isTv = clientType === 'TVHTML5';
  const clientName = isTv ? 'TVHTML5' : 'WEB';
  const clientVersion = isTv ? '7.20240901.00.00' : '2.20240901.00.00';

  const payload = {
    context: {
      client: {
        clientName,
        clientVersion,
        hl: 'en',
        gl: region,
        utcOffsetMinutes: 0
      }
    }
  };

  if (continuationToken) {
    payload.continuation = continuationToken;
  } else if (browseId) {
    payload.browseId = browseId;
  }

  return payload;
}

export function buildNextPayload({ videoId, continuationToken = null, region = 'US', clientType = 'WEB' } = {}) {
  const isTv = clientType === 'TVHTML5';
  const clientName = isTv ? 'TVHTML5' : 'WEB';
  const clientVersion = isTv ? '7.20240901.00.00' : '2.20240901.00.00';

  const payload = {
    context: {
      client: {
        clientName,
        clientVersion,
        hl: 'en',
        gl: region
      }
    }
  };

  if (continuationToken) {
    payload.continuation = continuationToken;
  } else if (videoId) {
    payload.videoId = videoId;
  }

  return payload;
}

export function buildSearchPayload({ query = '', continuationToken = null, region = 'US', params = 'EgIQAQ==', clientType = 'WEB' } = {}) {
  const isTv = clientType === 'TVHTML5';
  const clientName = isTv ? 'TVHTML5' : 'WEB';
  const clientVersion = isTv ? '7.20240901.00.00' : '2.20240901.00.00';

  const payload = {
    context: {
      client: {
        clientName,
        clientVersion,
        hl: 'en',
        gl: region
      }
    }
  };

  if (continuationToken) {
    payload.continuation = continuationToken;
  } else if (query) {
    payload.query = query;
    if (params) {
      payload.params = params;
    }
  }

  return payload;
}

