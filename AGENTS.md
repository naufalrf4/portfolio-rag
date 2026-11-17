# portfolio-rag

Standalone service repository. Keep its build self-contained and preserve the runtime/API boundary documented in README.md. Secrets belong in deployment environment, never in Git.

- Prefer the TypeSafe JEv API key delivered by Admin's authenticated internal LLM-config API. `TYPESAFE_API_KEY` is a temporary compatibility fallback only; if both exist, the Admin-managed key wins.
