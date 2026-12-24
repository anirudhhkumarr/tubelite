import React, { useState, useRef, useEffect } from 'react';
import { requestDeviceCode, pollDeviceToken } from '../api/innertube.js';

export default function AccountModal({
  isOpen,
  onClose,
  currentSession,
  onSaveSession,
  onClearSession
}) {
  const [deviceFlow, setDeviceFlow] = useState(null);
  const [isRequestingCode, setIsRequestingCode] = useState(false);
  const [copied, setCopied] = useState(false);
  const [statusMsg, setStatusMsg] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const abortRef = useRef(null);

  useEffect(() => {
    return () => {
      if (abortRef.current) {
        abortRef.current.abort();
      }
    };
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') onClose?.();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const handleStartDeviceSignIn = async () => {
    setIsRequestingCode(true);
    setErrorMsg('');
    setStatusMsg('');

    if (abortRef.current) {
      abortRef.current.abort();
    }
    abortRef.current = new AbortController();

    try {
      const codeData = await requestDeviceCode();
      setDeviceFlow(codeData);
      setIsRequestingCode(false);

      try {
        const tokenData = await pollDeviceToken(codeData.deviceCode, codeData.interval, abortRef.current.signal);
        onSaveSession({
          ...currentSession,
          ...tokenData,
          savedAt: new Date().toISOString()
        });
        setDeviceFlow(null);
        setStatusMsg('Signed in successfully.');
      } catch (pollErr) {
        if (!abortRef.current?.signal?.aborted) {
          setErrorMsg(pollErr.message || 'Authorization failed.');
          setDeviceFlow(null);
        }
      }
    } catch (err) {
      setIsRequestingCode(false);
      setErrorMsg(err.message || 'Failed to request sign-in code.');
    }
  };

  const handleCancelDeviceSignIn = () => {
    if (abortRef.current) {
      abortRef.current.abort();
    }
    setDeviceFlow(null);
    setErrorMsg('');
  };

  const handleCopyCode = async () => {
    if (!deviceFlow?.userCode) return;
    try {
      await navigator.clipboard.writeText(deviceFlow.userCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {}
  };

  const hasActiveSession = Boolean(currentSession?.accessToken || currentSession?.cookie || currentSession?.sapisid);

  return (
    <div className="modal-overlay active" onClick={onClose} role="dialog" aria-modal="true" aria-label="Account">
      <div className="sheet" onClick={(e) => e.stopPropagation()}>
        <div className="sheet-header">
          <h3 className="sheet-title">Account</h3>
          <button type="button" className="sheet-close" onClick={onClose} title="Close" aria-label="Close">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>

        <div className="sheet-body">
          {statusMsg && (
            <div className="sheet-alert sheet-alert-success">{statusMsg}</div>
          )}

          {errorMsg && (
            <div className="sheet-alert sheet-alert-error">{errorMsg}</div>
          )}

          {hasActiveSession ? (
            <div className="account-card">
              <div className="account-status-row">
                <div className="account-status-label">
                  <span className="status-dot" />
                  <div>
                    <div className="account-status-title">Connected</div>
                    <div className="account-status-sub">YouTube TV OAuth session active</div>
                  </div>
                </div>
                <button
                  type="button"
                  className="nav-btn danger-btn"
                  onClick={() => {
                    onClearSession();
                    setStatusMsg('');
                  }}
                >
                  Sign Out
                </button>
              </div>
            </div>
          ) : (
            <div className="account-card">
              {deviceFlow ? (
                <div className="device-flow">
                  <div className="device-code-label">Enter this code on Google</div>
                  <div className="device-code-display">{deviceFlow.userCode}</div>

                  <div className="device-code-actions">
                    <button
                      type="button"
                      className="nav-btn"
                      onClick={handleCopyCode}
                    >
                      {copied ? 'Copied' : 'Copy Code'}
                    </button>
                    <a
                      href={deviceFlow.verificationUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="nav-btn primary"
                      style={{ textDecoration: 'none' }}
                    >
                      Open google.com/device
                    </a>
                  </div>

                  <div className="device-waiting">
                    <span className="btn-spinner" />
                    <span>Waiting for approval…</span>
                  </div>

                  <button
                    type="button"
                    className="text-link-btn"
                    onClick={handleCancelDeviceSignIn}
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <div className="account-signin-panel">
                  <p className="account-signin-copy">
                    Sign in with your Google account to load your personalized feed, watch history, and search.
                  </p>
                  <button
                    type="button"
                    className="nav-btn primary account-signin-btn"
                    disabled={isRequestingCode}
                    onClick={handleStartDeviceSignIn}
                  >
                    {isRequestingCode ? (
                      <>
                        <span className="btn-spinner" />
                        <span>Generating Code…</span>
                      </>
                    ) : (
                      'Sign In with YouTube'
                    )}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
