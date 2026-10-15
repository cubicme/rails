# Definition
- Context which gives context about the project.
- Workflows are FSMs. Each step with a dispatch for the agent. Each step has a preferred agent.
- A separate service that gives an agent for each step based on quota - for mvp, it can just give the requested agent.
- UI editor with react flow for the workflows
- Runs with a context that starts with the initial state of a workflow with a custom dispatch
- UI shows the current state of the run
- it needs integration with the agents
