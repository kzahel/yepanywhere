# UI testing evidence

2026-12-26 — Port 3400. The user clarified that “tests can run on 3400
but temp sessions/projects should be cleaned up after.” The shared server
also supervises unrelated work. A test can inspect the running build or
create and remove its own fixtures there. An isolated instance still lets
an agent check unserved changes without restarting other sessions.
