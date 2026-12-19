# Baseline HTTP benchmarks

Autocannon measures HTTP throughput and latency under concurrent load. Capture
these measurements before introducing caching so later runs can be compared
against the same endpoint, machine, data, and environment.

Start the application and its MongoDB dependency, then run each command from
the repository root in a separate run:

```powershell
npx autocannon --connections 10 --duration 30 --pipelining 1 http://localhost:8001/
npx autocannon --connections 50 --duration 30 --pipelining 1 http://localhost:8001/
npx autocannon --connections 100 --duration 30 --pipelining 1 http://localhost:8001/
```

These commands use the lightweight root health endpoint. To measure a
database-backed API route, replace `/` with the route and supply any required
authentication headers or request body using Autocannon's options. Record the
exact command and the reported requests/second, latency, and error count for
each run. Run tests on a non-production instance and avoid comparing results
from different environments.
