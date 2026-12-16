# Tillitsgrenser og kontroller

Dependenator kjører i konsumentens GitHub Actions. Det er ingen felles driftstjeneste, database eller Nais-deploy. Hvert repo gir tilgang til sin kode. Behandle pakkeinnhold, PR-tekst, tester, logger, oppstrøms dokumentasjon og foreslåtte rettelser som upålitelige data.

```mermaid
flowchart TD
    A["Tidsplan eller bruker med skrivetilgang"] --> B["Velger på standardbranchen"]
    D["Dependabot-PR og CI"] -->|"Metadata og commit"| B
    B -->|"Valgt PR og SHA"| C["Lesetilgang til repoet og godkjente verktøy"]
    R["GitHub Packages"] -->|"Kontrollerte pnpm-pakker"| C
    C -->|"Kode og filtrerte feillinjer"| M["GitHub Copilot"]
    M -->|"Forslag"| G["Trusselkontroll, filkontroll og ny PR-sjekk"]
    G -->|"Begrenset skrivejobb"| D
    D -->|"Eksakt SHA"| V["Bygg, test og CodeQL med lesetilgang"]
    V -->|"Resultat og jobbreferanser"| H["Rapport og menneskelig review"]
    D -->|"Bare urørte oppdateringer"| E["Separat kontroll for automerge"]
    E -->|"GitHub App, forventet SHA"| Q["GitHubs merge-kø og påkrevd CI"]
```

## Hva må være på plass?

- Beskytt standardbranchen. Krev PR, eiergodkjenning av workflows og oppsett, nye godkjenninger ved push og påkrevde sjekker. Begrens hvem som kan endre regler, miljøer og nøkler. Kontroller andre jobber som kan skrive, deploye eller utløses av en endring i PR-en.
- Tillat bare repoer der kildekode, PR-er, byggefeil og instruksjoner kan behandles av GitHub Copilot. Bruk syntetiske testdata. Ikke legg brukerdata eller hemmeligheter i logger eller instruksjoner. Sjekk tilgang og lagringstid for Actions-logger og artefakter i konsumentrepoet.
- Bruk midlertidige GitHub-hostede runners. Utvid nettverkslisten bare for konkrete behov. Brannmuren for agenten gjelder ikke ordinære byggesteg. Disse kjører prosjektkode med nettverk. De skal aldri ha produksjonshemmeligheter, mulighet til å deploye eller tilgang til automerge-nøkkelen.
- Bruk Dependabot med `cooldown` for versjonsoppdateringer. Kontroller alder, avsender, publiseringshistorikk og faktisk diff ved endring av en action. Patch, minor og bytte av SHA sier lite om risiko. La automerge være av når et repo krever menneskelig gjennomgang av alle slike oppdateringer.

## Trusselmodell

| Risiko | Kontroll i produktet | Det teamet må kontrollere |
| --- | --- | --- |
| Falsk identitet | Velgeren sjekker Dependabot, repo og målgren. En personlig kommando krever skrivetilgang. Automerge sjekker signatur, avsender og siste push. | Fjern foreldede tilganger. Begrens andre workflows med skrivetilgang. |
| Endret kode eller rapport | Full SHA, kontroll av bundle og patch, vanlige tekstfiler, ny kontroll før push og validering av siste commit. Rapporten sjekker kjøring og publiserende jobb. | Endret SHA krever ny kontroll. Bygg som kjører PR-kode kan gi misvisende resultater. Bruk uavhengige påkrevde sjekker. |
| Manglende sporbarhet | PR-kommentar er knyttet til kjøring og commit. Publisering etterkontrollerer tag og uforanderlighet. | Behold nødvendig historikk og kontroller auditloggen ved avvik. |
| Datadeling | pnpm henter kjente private pakkenavn separat. Agenten får høyst 100 korte feillinjer per jobb fra inntil fem jobber. Vanlige sensitive mønstre filtreres. | Et filter kan overse verdier. Kontroller dataklassifisering, CI-logger, domener og tilgang til private pakker. |
| Ukontrollert forbruk | Tom kø bruker ingen modell. Høyst én ny vurdering per planlagt kjøring og [grenser per jobb](agent.md). Manuelle bestillinger kommer i tillegg. | Overvåk nye forsøk og samlet forbruk på tvers av repoer. Terskelen per workflow er ingen organisasjonsgrense. |
| Utvidede rettigheter | Agenten kan lese kode. Separate jobber publiserer, validerer og rapporterer. Aktiv automerge kontrollerer forventet commit og bruker teamets app eller den sentrale tjenesten. | GitHub håndhever beskyttelse av grener og miljøer. En appnøkkel gir tilgang til alle appens installasjoner. Unngå bypass. |

## App og eierskap

Kommentaren bruker GitHub Actions i teamets eget repo. Vurdering og validering kan aldri bestille sentral automerge. Den separate [automerge-jobben](github-app.md) får bare `id-token: write` i sentral modus. Den sender en signert jobbidentitet til en fast adresse. Tjenesten verifiserer jobb, repo og versjon, leser selv fra GitHub og utfører godkjenning og køforespørsel. Ingen appnøkkel eller installasjonstoken returneres.

Den som kontrollerer appen, nøkkelen eller tjenesten kan påvirke alle valgte repoer. Tilgangslisten i tjenesten begrenser normal bruk. GitHubs installasjonsvalg og regler uten bypass er uavhengige grenser. Vurder eierskap, hendelseshåndtering og hvem som kan endre tjenesten og dens miljø før dere kobler til repoer.

## Viktige avgrensninger

- GitHub-verktøyene filtrerer på `approved` og bruker repoets jobbtoken. Agenten kan også lese offentlige oppstrømskilder. Internett, Git-innhold og byggelogger må fortsatt behandles som data. Gjennomgang av forslag og trusselkontroll erstatter aldri menneskelig godkjenning av rettelser.
- Filkontrollen tolker ikke innholdet i Nais-manifester. Med `allowNais` må eier kontrollere blant annet `accessPolicy`, hemmelighetsreferanser, image, ingress og forskjeller mellom miljøer før merge. Vurdering og validering krever ingen registrering av Dependenator som deployrepo i Nais.
- GitHub kan godta en ny push mellom to API-kall. Etterprøv alltid SHA på valideringen. En forespørsel om køplass binder head, mens riktig målgren, gjeldende regler og tester på selve køen må håndheves av GitHub.
- GitHub Actions-tokens tildeles per jobb. Bare det isolerte pnpm-steget får eksplisitt pakketoken ved frossen installasjon. npm og ny lockfil har en separat prosess med betrodd utgangspunkt. Ikke gi tilgang til flere pakker enn bygget trenger.
- Bruk [stans og gjenoppretting](../SECURITY.md) ved avvik. [Utviklingsveiledningen](utvikling.md) beskriver testene før lansering.

## Grunnlag for gjennomgangen

[Security Playbook for GitHub](https://github.com/navikt/security-playbook/blob/main/docs/08-sikker-utvikling/github.md) · [Leverandørkjeden](https://github.com/navikt/security-playbook/blob/main/docs/08-sikker-utvikling/supply-chain.md) · [Dependabot og AppSec](https://github.com/navikt/security-playbook/blob/main/docs/10-verktoy/dependabot.md) · [AppSecs automerge](https://github.com/navikt/automerge-dependabot) · [Navs Actions-instruks](https://github.com/navikt/copilot/blob/main/instructions/github-actions.instructions.md) · [GitHubs sikkerhetsråd](https://docs.github.com/en/actions/reference/security/secure-use) · [Agentiske workflows](https://github.github.com/gh-aw/introduction/architecture/) · [Nais og bygg](https://doc.nais.io/build/how-to/build-and-deploy/) · [Nais accessPolicy](https://docs.nais.io/workloads/reference/access-policies/)
