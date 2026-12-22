import { ATTRIBUTION } from "@encore/contracts";

export function About() {
  return (
    <main className="page" data-testid="about" id="main">
      <h1>About Encore</h1>
      <p className="lead">
        Encore is an overnight reliability shift for a checkout service. It stops a worker at chosen points in an order, resumes it, and
        checks that nothing was charged, saved or sent twice. When it finds a defect it asks Tirion for a small repair, replays the same
        scenario against the fix and leaves the decision to you in the morning.
      </p>
      <h2>Credits</h2>
      <p data-testid="attribution">{ATTRIBUTION}</p>
      <ul className="plain">
        <li>
          <a href="https://www.wemakedevs.org/hackathons/nightshift" target="_blank" rel="noopener noreferrer">
            WeMakeDevs Night Shift
          </a>
        </li>
        <li>
          <a href="https://www.tirioncode.com" target="_blank" rel="noopener noreferrer">
            Tirion
          </a>
        </li>
        <li>
          <a href="https://github.com/future-agi/omega" target="_blank" rel="noopener noreferrer">
            Omega
          </a>
        </li>
      </ul>
      <p>Text attribution only. This does not imply sponsorship, certification or endorsement of Encore.</p>
    </main>
  );
}
