# Incremental implementation

Do not wait for every module in a feature to have a complete specification before coding. A module or a cohesive vertical slice may enter implementation once its role and ownership, boundaries and dependencies, and the APIs or contracts needed for that slice are clear and reviewed. Unrelated modules and later functionality can be designed and implemented incrementally.

Follow the repository's spec-driven and TDD workflow for the behavior being implemented: document and review its relevant contract, resolve material questions affecting that slice, write focused tests, and then implement. An unresolved contract, security requirement, or dependency that affects the slice remains a blocker; do not invent or claim unsupported behavior. Draft interfaces can be implemented incrementally when their applicable contract is sufficiently defined, without treating the whole feature or protocol as finalized.
