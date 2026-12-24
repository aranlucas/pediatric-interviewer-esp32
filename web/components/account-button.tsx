"use client";

import { useState } from "react";
import { z } from "zod";

type Props = { status?: number };

export function AccountButton({ status = 200 }: Props) {
  const [error, setError] = useState(false);
  const login = status === 401;

  async function submit() {
    try {
      const response = await fetch(login ? "/api/auth/sign-in/social" : "/api/auth/sign-out", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          login
            ? {
                provider: "sidequest",
                callbackURL: location.pathname,
                disableRedirect: true,
                errorCallbackURL: "/?denied=1",
              }
            : {},
        ),
      });

      if (!response.ok) {
        throw new Error("Account request failed");
      }

      location.replace(
        login ? z.object({ url: z.string() }).parse(await response.json()).url : "/",
      );
    } catch {
      setError(true);
    }
  }

  return (
    <div className={status === 200 ? "" : "loading-shell"}>
      {status === 503 ? (
        <p>Shared sign-in is unavailable. Check the server configuration.</p>
      ) : (
        <section className={status === 200 ? "" : "connection-fallback"}>
          {login && <h1>Angry Cat Oral Boards</h1>}
          {(status === 403 ||
            (login && typeof window !== "undefined" && location.search.includes("denied=1"))) && (
            <p>Access denied. Contact the operator to check your account.</p>
          )}
          <button
            type="button"
            className={status === 200 ? "sign-out-button" : undefined}
            onClick={() => {
              submit().catch((reason) => window.reportError(reason));
            }}
          >
            {login ? "Sign in with Sidequest" : "Sign out"}
          </button>
          {error && <p role="alert">Account request failed. Try again.</p>}
        </section>
      )}
    </div>
  );
}
