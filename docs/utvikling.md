# Test og versjonering

Bruk Node.js 24 eller nyere, Bash 5, moderne Ruby med Minitest og libyaml, Python 3, Git og jq. Kontroller arbeidsflyten fra produktets rot.

```sh
bash tests/test.sh
bash actions/automerge/selector/lockfile.test.sh
zizmor --offline --pedantic .github/workflows/ actions
node tests/compile.mjs
```

Den andre testen trenger npm og Corepack og henter offentlige pakker. De to siste bruker zizmor. Kompilering krever GitHub CLI med gh-aw. CI kontrollerer sjekksummen for kompilatoren og sikkerhetsverktøyet. Sju profilvarianter kompileres fra lokal importcache, skannes og kompileres på nytt uten filendringer. Den starter ingen Actions-jobb. Kompilatoren kan varsle om eksperimentell støtte for plugins. Kontroller genererte jobber og rettigheter ved oppgradering av gh-aw.

Velgeren og kontrollskriptene ligger i [actions/automerge/selector](../actions/automerge/selector/). [Agentworkflowen](../.github/workflows/shared/dependenator.md) og [valideringen](../.github/workflows/dependency-validation.yaml) bruker de samme installasjonsverktøyene. [Rapporten](../actions/dependency-validation-report/report.js) kjører i en separat jobb som bare leser resultater og PR-metadata. Ikke kjør PR-kode i denne jobben eller i automerge.

## CodeQL for produktet

[Test Dependenator](../.github/workflows/test.yaml) er produktets eneste CodeQL-oppsett (Advanced setup). Det kjører `security-extended` for GitHub Actions, JavaScript/TypeScript, Python og Ruby på PR-er, i merge-køen og ved push til `main`. Bare språkjobbene kan skrive til Code scanning. De sender samme rapport til Security som de kontrollerer lokalt. I merge-køen kontrolleres den midlertidige commiten bare lokalt. Ingen databaser lastes opp.

`Produktkontroll` krever fire fullførte analyser uten funn. Se språkjobben for regel, fil og linje. Nye spørringer testes når Dependabot oppdaterer den SHA-låste CodeQL-actionen. [Release](../.github/workflows/release.yaml) kontrollerer de seks jobbene fra siste push og fire rapporter i Security for samme commit på `main`, både før og etter miljøgodkjenning. Mangler en rapport, sjekk opplastingen i den aktuelle språkjobben og kjør den på nytt før release.

### Bytt fra Default setup

1. Slå av **Default setup** i **Settings → Advanced Security → CodeQL analysis** før du pusher endringen. Bekreft at `gh api repos/navikt/dependenator/code-scanning/default-setup --jq .state` gir `not-configured`. GitHub [avviser opplasting når Default setup er aktivt](https://docs.github.com/en/code-security/reference/code-scanning/sarif-files/troubleshoot-sarif-uploads/default-setup-enabled).
2. Bruk den eksisterende arbeidsflyten. Unngå å opprette en ekstra CodeQL-fil i veiviseren. Kontroller alle fire språkjobbene på PR-en.
3. Etter merge, åpne **Security → Code scanning → Tool status** og bekreft alle fire språk på siste `main`. Sjekk hvilken konfigurasjon eldre varsler tilhører før du følger dem opp.

## Før første publisering

1. Avklar synlighet og rettigheter til kildekoden. Gi eierteamet administrativ tilgang og bekreft at GitHub kjenner igjen [.github/CODEOWNERS](../.github/CODEOWNERS). Aktiver privat rapportering, secret scanning med push protection, dependency graph, sikkerhetsoppdateringer og Advanced setup som beskrevet over.
2. Beskytt `main` mot sletting og force-push. Krev PR, godkjenning fra kodeeier, ny godkjenning etter endringer og begge sjekkene `Produktkontroll` og `Kompiler profiler` fra GitHub Actions. Kontroller håndhevingen med en PR og uten bypass.
3. Aktiver [uforanderlige utgivelser](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases) før første tag. Opprett GitHub-miljøet `release`, begrens det til `main` og krev uavhengig godkjenning. Releasejobben har ingen egen privatnøkkel. Etter publisering kontrollerer den at utgivelsen er uforanderlig og taggen peker riktig.
4. Prøv reell import fra et annet repo med full SHA. Kontroller at [valideringsverktøyene](../actions/validation-tools/action.yaml) lastes fra samme versjon som workflowen med `$/`. Bare bygg og separat skanning sjekker ut appen. Verifiser at en flyttet PR-gren avvises før prosjektkode kjøres.

## Før en versjon tas i bruk

- Gå gjennom endringer i rettigheter, action-pinner, tillatte filer og nettverk. Kontroller at alle interne referanser peker på riktig produkt. Produktet forutsetter navnet `navikt/dependenator`.
- Publiser en uforanderlig versjon fra kontrollert `main` med [Release](../.github/workflows/release.yaml). Kontroller at apper som skal bruke den kan lese både actions og delt workflow.
- Prøv en reell installasjon i et testrepo. Kjør på nytt med samme innstillinger og sjekk at ingen filer endres. Test en grønn patch, en major som ikke trenger endringer og en PR med en reell CI-feil. Verifiser at ny head gjør et tidligere resultat ubrukelig.
- Kontroller at én kommando bare behandler én PR, at en bruker uten skrivetilgang ikke starter en vurdering, og at duplikater ikke gir nye publiseringer ved ny kjøring av feilede jobber.
- Verifiser automerge først i lesemodus og deretter med en isolert app. Prøv en påkrevd sjekk som ikke rapporterer. GitHub må nekte merge. Kontroller at godkjenningen trekkes tilbake og at køen faktisk kjører full CI før ordinær bruk.
