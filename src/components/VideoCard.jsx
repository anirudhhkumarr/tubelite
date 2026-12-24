import React, { useState } from 'react';

export default function VideoCard({ video, onPlay }) {
  const [imgError, setImgError] = useState(false);
  const thumbnail =
    video.thumbnailUrl ||
    video.thumbnail ||
    (video.thumbnails && video.thumbnails.length > 0
      ? video.thumbnails[video.thumbnails.length - 1].url
      : null) ||
    `https://i.ytimg.com/vi/${video.id}/mqdefault.jpg`;

  const channelAvatar = video.channelThumbnailUrl || video.channelThumbnail || null;
  const published = video.publishedTime || video.publishedAt || '';

  return (
    <article
      className="video-card"
      onClick={() => onPlay(video)}
      role="button"
      tabIndex={0}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onPlay(video);
        }
      }}
    >
      <div className="thumbnail-wrap">
        <img
          src={thumbnail}
          alt={video.title}
          className="thumbnail-img"
          loading="lazy"
          decoding="async"
        />
        <div className="card-play-overlay" aria-hidden="true">
          <div className="play-glyph-circle">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
              <path d="M8 5.14v13.72a1 1 0 0 0 1.52.85l11-6.86a1 1 0 0 0 0-1.7l-11-6.86A1 1 0 0 0 8 5.14z" />
            </svg>
          </div>
        </div>
        {video.duration && (
          <span className="duration-badge">{video.duration}</span>
        )}
      </div>

      <div className="video-details">
        <div className="channel-avatar">
          {channelAvatar && !imgError ? (
            <img
              src={channelAvatar}
              alt={video.channelTitle}
              onError={() => setImgError(true)}
              loading="lazy"
              decoding="async"
            />
          ) : (
            (video.channelTitle || 'T')[0].toUpperCase()
          )}
        </div>
        <div className="meta-wrap">
          <h3 className="video-title" title={video.title}>
            {video.title}
          </h3>
          <div className="channel-title">
            <span>{video.channelTitle}</span>
          </div>
          {(video.views || published) && (
            <div className="video-stats">
              {video.views && <span>{video.views}</span>}
              {video.views && published && <span> · </span>}
              {published && <span>{published}</span>}
            </div>
          )}
        </div>
      </div>
    </article>
  );
}
