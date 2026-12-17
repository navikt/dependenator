# Tidsplan og sikkerhetsvarsler

## La Dependabot gå først

Velg et fast tidspunkt mellom kl. 00.30 og 01.47 i `Europe/Oslo` for ordinære versjonsoppdateringer. Fordel gjerne repoene over ulike minutter. Det gir CI tid før Dependenator vurderer opptil én ny PR per repo kl. 03.23 og én kl. 05.23 på hverdager. [Automerge](automerge.md) kontrollerer åpne PR-er fra kl. 07.17 og krever ingen nattvurdering.

Rediger `schedule` under hvert aktuelt økosystem i `.github/dependabot.yml`. Behold intervallet og øvrige innstillinger. Her er et eksempel med ukentlig oppdatering.

```yaml
schedule:
  interval: weekly
  time: "01:14"
  timezone: Europe/Oslo
```

Bruk `cronjob` for intervaller som allerede bruker `cron`. Se [GitHubs regler for tidsplaner](https://docs.github.com/en/code-security/reference/supply-chain-security/dependabot-options-reference#schedule). Dependenator viser rådet ved nattprofil uten å tolke eller endre filen. [Sikkerhetsoppdateringer](https://docs.github.com/en/code-security/concepts/supply-chain-security/dependabot-security-updates) kan komme hele døgnet.

## Finn åpne varsler uten en åpen sikkerhets-PR

Kjør lokalt med [GitHub CLI](https://cli.github.com/manual/gh_api) og en innlogget konto som allerede kan lese repoets Dependabot-varsler. Oppgi ett eller flere repoer.

```sh
node ../dependenator/bin/dependenator.mjs alerts navikt/repo
```

Åpne lenkene til Security, start med høyest alvorlighetsgrad og sjekk om en ordinær versjons-PR allerede dekker rettelsen. En manglende kobling hos GitHub kan også bety at Dependabot ikke finner en sikker versjon eller en indirekte avhengighet. Kontroller avhengighetskjeden før du oppretter en ny PR.

Kommandoen leser bare fra GitHub. Den bruker den aktive kontoen i `gh`, ignorerer `GH_TOKEN` og `GITHUB_TOKEN` og avviser kjøring i CI. Den starter ingen vurdering. Behold resultatene lokalt. Ved manglende tilgang eller ufullstendige svar får du en feil for det aktuelle repoet og avslutningskode 1.
