import React, { useState, useRef } from 'react';
import TubelightIcon from './TubelightIcon.jsx';

export default function Navbar({
  searchQuery,
  onSearchChange,
  onSearchSubmit,
  onClearSearch,
  onOpenAccount,
  onSignIn,
  hasSession,
  onLogoClick,
  loading = false
}) {
  const [isSearchExpanded, setIsSearchExpanded] = useState(false);
  const inputRef = useRef(null);

  const handleClear = () => {
    if (onClearSearch) {
      onClearSearch();
    } else {
      onSearchChange('');
    }
    inputRef.current?.focus();
  };

  const handleBrandClick = () => {
    if (onLogoClick) {
      onLogoClick();
    } else {
      window.location.reload();
    }
  };

  const handleSubmit = (e) => {
    e?.preventDefault?.();
    inputRef.current?.blur();
    setIsSearchExpanded(false);
    if (onSearchSubmit) {
      onSearchSubmit(e);
    }
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Enter') {
      handleSubmit(e);
    }
  };

  const handleCollapseSearch = () => {
    setIsSearchExpanded(false);
    inputRef.current?.blur();
  };

  return (
    <header className={`navbar ${isSearchExpanded ? 'search-expanded' : ''}`}>
      <div className="navbar-inner">
        <div
          className="brand"
          onClick={handleBrandClick}
          title="TubeLite Home"
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') handleBrandClick();
          }}
        >
          <div className="brand-tubelight-icon">
            <TubelightIcon size={28} />
          </div>
          <span className="brand-name">Tube<span className="brand-lite">Lite</span></span>
        </div>

        <form className="search-container" onSubmit={handleSubmit}>
          <div className="search-input-wrap">
            {isSearchExpanded && (
              <button
                type="button"
                className="search-back-btn"
                onClick={handleCollapseSearch}
                title="Back"
                aria-label="Back"
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="15 18 9 12 15 6" />
                </svg>
              </button>
            )}
            <span className="search-leading-slot" aria-hidden="true">
              {loading ? (
                <span className="search-btn-spinner" />
              ) : (
                <svg className="search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="11" cy="11" r="7.5" />
                  <line x1="20" y1="20" x2="16.4" y2="16.4" />
                </svg>
              )}
            </span>
            <input
              ref={inputRef}
              type="search"
              enterKeyHint="search"
              className="search-input"
              placeholder="Search"
              aria-label="Search TubeLite"
              value={searchQuery}
              onChange={(e) => onSearchChange(e.target.value)}
              onFocus={() => setIsSearchExpanded(true)}
              onBlur={() => setIsSearchExpanded(false)}
              onKeyDown={handleKeyDown}
            />
            {searchQuery && (
              <button
                type="button"
                className="search-clear"
                onMouseDown={(e) => e.preventDefault()}
                onClick={handleClear}
                title="Clear search"
                aria-label="Clear search"
              >
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round">
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            )}
          </div>
        </form>

        <div className="nav-actions">
          {hasSession ? (
            <button
              type="button"
              className="nav-avatar-btn"
              onClick={onOpenAccount}
              title="Account"
              aria-label="Account"
            >
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="8.5" r="4" />
                <path d="M4.5 20c1.4-3.7 4.2-5.5 7.5-5.5s6.1 1.8 7.5 5.5" />
              </svg>
            </button>
          ) : (
            <button
              type="button"
              className="nav-btn primary"
              onClick={onSignIn}
              title="Sign in"
            >
              Sign In
            </button>
          )}
        </div>
      </div>
    </header>
  );
}
