/** Safety note, data sources and the privacy link, at the end of each screen's panel. */
export function AppFooter() {
  return (
    <footer className="app-footer">
      Advice stays within posted speed limits and traffic law. Conditions change, so drive to the road in front of you.
      Vehicle data: fueleconomy.gov. Routing and traffic: TomTom when configured.{' '}
      <a href={`${import.meta.env.BASE_URL}privacy.html`}>Privacy</a>
    </footer>
  );
}
