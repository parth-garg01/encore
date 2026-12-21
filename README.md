# Encore

Encore runs a Node.js checkout queue worker under test overnight. It stops the worker at named points, replays the failures, has Tirion propose a fix, and checks the fix on a clean run. In the morning you get a replayable failure, a proposed patch, and evidence of whether the patch worked.

> Built for WeMakeDevs Night Shift with Sonar's Tirion and SonarQube Cloud, and Future AGI's Omega. Sonar and Future AGI sponsor the hackathon.

Status: under construction. See `docs/architecture.md`.
