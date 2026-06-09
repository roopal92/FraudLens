"""FraudLens — a self-improving multi-agent fraud-investigation system on Google ADK,
deeply instrumented with OpenTelemetry / OpenInference into Arize Phoenix."""
from ._env import load_env

# load .env (repo-root / agent/) before any module reads GEMINI_API_KEY etc.
load_env()

__version__ = "0.1.0"
