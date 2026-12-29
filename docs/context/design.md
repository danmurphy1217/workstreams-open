# Design

- Small dependency-free core modules (`node:` builtins) with injectable clocks, stores and probes.
- Server binds to loopback only; the browser UI is plain JS in `public/`.
- Durable state is written atomically and survives restart; runs resume from recorded state.
- Each implementor owns a disjoint set of files; integration happens on a lead-chosen revision.
