[Dependenator](../README.md) / Sikkerhet

# Hva får tilgang til repoet?

Vurdering, validering og automerge med teamets app kjører i teamets GitHub Actions. Dere trenger ingen egen tjeneste på Nais. [Sentral automerge](github-app.md) er en egen pilot med en annen driftsmodell.

> [!IMPORTANT]
> Bruk Dependenator bare der GitHub Copilot kan behandle kildekode, instruksjoner, PR-innhold og byggefeil. Bruk syntetiske testdata. Ved mistanke om uønsket tilgang eller godkjenning, [stans jobbene og meld fra privat](../SECURITY.md).

## Før dere aktiverer vurdering

- Beskytt standardgrenen. Krev PR, kodeeier for arbeidsflyter og konfigurasjon, nye godkjenninger etter push og uavhengige, påkrevde tester.
- Kontroller hvilke jobber en push eller endring av utkaststatus kan starte. Bruk midlertidige GitHub-hostede kjørere. Bygg av PR-kode skal ikke kunne deploye eller lese produksjonshemmeligheter eller appnøkler.
- Gjennomgå nettverkstilgang, private pakker, logger og lagringstid for artefakter. Begrens ekstra domener i `network`. Nettverksreglene for vurderingen gjelder ikke ordinære byggesteg.
- Behandle pakkeinnhold, dokumentasjon, PR-tekst og logger som upålitelige data. Vanlige sensitive mønstre filtreres i CI-utdragene, men filteret kan overse verdier. Vurderingen kan få inntil 100 korte feillinjer fra hver av opptil fem jobber.

## Hvem kan gjøre hva?

| Del | Tilgang og kontroll |
| --- | --- |
| Valg av PR | Sjekker avsender, repo, målgren og commit. Kan kommentere og starte arbeidsflyter. En personlig bestilling krever skrivetilgang. |
| Vurdering | Leser kode, utvalgte byggelogger og oppstrømskilder. Foreslår en endring i en isolert arbeidskopi. |
| Publisering | Egne jobber med skrivetilgang kontrollerer rettelsen, oppdaterer PR-en og kan pushe til Dependabot-grenen. |
| Validering | Bygger og tester en bestemt commit med lesetilgang. |
| Rapport | Oppdaterer kommentaren og kan endre utkaststatus. Det krever `pull-requests: write` og `contents: write`. Jobben kjører ingen PR-kode. |
| Automerge | En separat jobb verifiserer avsender, signatur, siste push, sjekker og SHA. Bare [aktiv automerge](automerge.md) kan bruke en app til å godkjenne og be om køplass. |

## Hva kan endres?

En rettelse kan omfatte kildekode, tester, lagrede testresultater (snapshots), `build.gradle.kts` og `libs.versions.toml`. I rotens `package.json` kan den oppdatere eller fjerne eksisterende avhengigheter i `dependencies`, `devDependencies` og `peerDependencies`. I denne filen kan den verken legge til pakker eller endre `scripts`. Les Gradle-endringer nøye. Der finnes ingen tilsvarende kontroll av innholdet. Arbeidsflyter, Gradle-wrapperen og låsfiler kan ikke redigeres direkte i rettelsen. Se [filkontrollen](../actions/automerge/selector/manifests.js) og [reglene for package.json](../actions/automerge/selector/package-json.js).

**Overstyringer i pnpm.** Hvis Dependabot oppgraderer `jsdom` fra `29.1.1` til `31.3.0`, kan en eksisterende `overrides`-regel fortsatt tvinge testene til å bruke `29.1.1`. Dependenator kan [oppdatere denne ene versjonen](../actions/automerge/selector/pnpm-override.js) i rotens `pnpm-workspace.yaml`. Det krever én signert Dependabot-commit med en eksakt versjonsøkning i rotens `dependencies` eller `devDependencies`. Alle andre innstillinger må være byte for byte uendret. Låsfilen gjenskapes og kontrolleres før push. Sjekk også pakker som bruker den overstyrte avhengigheten indirekte. Nye regler, sletting, intervaller og sammensatte overstyringer krever manuell oppfølging. Det samme gjelder kommentarer rett over eller i blokken. De kan forklare hvorfor en versjon må beholdes.

- **Før push** kontrolleres blant annet trusler, filstier, filtyper, endringssett og gjeldende PR. Ved behov lager en separat jobb en ny låsfil fra godkjente manifestendringer. Sjekk siste commit, også etter en egen låsfilcommit.
- **Ved konflikt** kan nattjobben gjøre en tidligere vurdert PR til utkast og flytte grenen tilbake til Dependabots commit. Det krever bekreftet historikk uten menneskelige push og kontroll av forventet SHA. Les kommentaren før du ber Dependabot oppdatere grenen.
- **Endringer i Nais-filer** er deaktivert som standard. Med `allowNais: true` kan rettelser omfatte Nais-manifester og tilhørende miljøfiler. Filkontrollen tolker ikke tilgangene. Gå gjennom `accessPolicy`, hemmelighetsreferanser, image, ingress og forskjeller mellom miljøer.

Gå alltid gjennom endringer i tester og byggeskript. En grønn test kan skyldes at rettelsen svekket testen. Trusselkontrollen er ett av flere tiltak. En person må vurdere rettelsen.

## Installasjon fra låsfil

For pnpm sammenlignes manifestene i PR-en med en betrodd felles stamfar. Et eget steg henter godkjente pakker fra GitHub Packages med lesetilgang. Den frosne installasjonen bruker PR-ens versjoner uten å gi pakketokenet til prosjektets skript. npm og generering av ny låsfil har egne kontroller.

Ved avvik, sammenlign `packageManager`, manifestene i alle delprosjekter og låsfilen med utgangspunktet. Kontroller tilgang til berørte private pakker. Rett avvikene før ny validering. Unngå å løse installasjonsfeil ved å sende en nøkkel til PR-kode.

## CodeQL

Den separate valideringen ser etter GitHubs samlede CodeQL-sjekk på den aktuelle commiten. Hvis sjekken mangler ved start, analyserer den også utgangspunktet og PR-en og sammenligner funn. Den bruker verktøyene som følger den låste CodeQL-actionen (`tools: linked`). En ventende eller feilet sjekk regnes ikke som bestått.

Når en signert Dependabot-commit bare bytter én SHA i et kall til en gjenbrukbar workflow, avgrenses den ekstra sammenligningen til GitHub Actions. Dependenator kontrollerer begge filtrærne, filinnholdet og plasseringen av `uses` i YAML. Ved tvil analyseres alle språk i profilen. Bygg, tester, ordinær CI og GitHubs sikkerhetskrav gjelder fortsatt. Gå også gjennom endringene i workflowen som kalles.

Sjekk [rådene om Kotlin og Ktor](agent.md#vanlige-problemer) ved byggefeil. Selve Dependenator-repoet har [eget oppsett for CodeQL](utvikling.md#codeql-for-produktet).

## Hva må GitHub håndheve?

En ny push kan komme mellom to API-kall. Sammenlign alltid SHA i rapporten med siste commit. Køforespørselen gjelder en bestemt commit på PR-grenen. GitHub må håndheve riktig målgren, påkrevde sjekker og tester i merge-køen.

Bruk `cooldown` for versjonsoppdateringer der det passer. Kontroller avsender, alder, publiseringshistorikk og faktisk diff ved endring av en action. Behold automerge avslått hvis teamet krever at en person leser alle endringer. Følg også med på [forbruk og nye forsøk](tidsplan.md#forbruk).

## Videre lesing

- Navs Security Playbook om [GitHub](https://github.com/navikt/security-playbook/blob/main/docs/08-sikker-utvikling/github.md), [leverandørkjeden](https://github.com/navikt/security-playbook/blob/main/docs/08-sikker-utvikling/supply-chain.md) og [Dependabot](https://github.com/navikt/security-playbook/blob/main/docs/10-verktoy/dependabot.md)
- [Navs Actions-instruks](https://github.com/navikt/copilot/blob/main/instructions/github-actions.instructions.md), [GitHubs sikkerhetsråd](https://docs.github.com/en/actions/reference/security/secure-use) og [arkitekturen i gh-aw](https://github.github.com/gh-aw/introduction/architecture/)
- Nais om [bygg og deploy](https://doc.nais.io/build/how-to/build-and-deploy/) og [tilgang mellom apper](https://docs.nais.io/workloads/reference/access-policies/)
