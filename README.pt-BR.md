**[English](README.md)** · **[Changelog em português](CHANGELOG.pt-BR.md)** · **[Changelog in English](CHANGELOG.md)**

# nimsync

> Sincroniza catálogos de provedores de IA (NVIDIA NIM, Google AI Studio, Groq, OpenRouter, AIHubMix, gateways custom) com a whitelist de modelos do seu OpenCode — **grátis primeiro**.

Descobre **modelos novos**, detecta os que **morreram** e avisa dos que estão **deprecando**. A filosofia é **grátis primeiro**: provedores free exigem apenas uma chave gratuita, provedores freemium adicionam somente os IDs gratuitos por padrão, e modelos pagos são **sempre opt-in**.

## Por quê?

As listas de modelos mudam o tempo todo: o Kimi K3 foi descontinuado com o usuário configurado; o GLM 5.3 saiu do catálogo NVIDIA mas continuou servindo (sunset); o AIHubMix pode listar um ID `*-free` que já responde `model_retired`. A listagem da conta sozinha não basta: o nimsync sonda as rotas antes de recomendar adições ou remoções.

## Instalação

### Pelo AUR (Arch Linux)

```bash
paru -S nimsync-bin
# ou: yay -S nimsync-bin
```

### Pelo npm (requer Bun)

```bash
npm install -g nimsync-cli
nimsync --version
nimsync-stats --help
```

> O pacote no npm é `nimsync-cli` (o nome `nimsync` já é usado por outro pacote); o comando instalado continua sendo `nimsync`.

### Pelo código-fonte

```bash
bun install
ln -sf "$(pwd)/src/index.ts" ~/.local/bin/nimsync   # comando global
```

## Provedores

| Provedor | Tier | O que você recebe | Chave | Marcador |
|---|---|---|---|---|
| NVIDIA NIM | `free` | Endpoints de trial listados no build.nvidia.com | `NVIDIA_API_KEY` | ` ·NIM` |
| Google AI Studio | `free` | Catálogo Gemini, cota grátis por conta | `GOOGLE_API_KEY` (ou `GEMINI_API_KEY`) | ` ·GEM` |
| Groq | `free` | Modelos abertos rápidos, cota grátis por conta | `GROQ_API_KEY` | ` ·GROQ` |
| OpenRouter | `freemium` | Só IDs `:free` por padrão | `OPENROUTER_API_KEY` | ` ·OR` |
| AIHubMix | `freemium` | Só IDs `-free`/`:free` (ou custo `0/0`) por padrão | `AIHUBMIX_API_KEY` | ` ·MIX` |
| Custom | `paid` | Qualquer gateway OpenAI-compatible seu | sua env var | você escolhe |
| Ollama | `local` | Apenas detecção — o OpenCode já lista os modelos locais | — | — |

**Pago nunca é o default.** Provedores freemium só expõem as rotas pagas quando você pede (`--include-paid`, ou `p` na TUI); essas linhas recebem a tag `[$]`.

## Uso

| Comando | O que faz | Escreve na config? |
|---|---|---|
| `nimsync` | TUI interativa (checkboxes, cursor, aplicar) | só com confirmação |
| `nimsync providers` | painel de provedores: tier, chave detectada, estado, contagem de modelos | **nunca** |
| `nimsync init` | wizard de onboarding (grátis primeiro) quando nada está configurado | sim, com backup |
| `nimsync init --profile google` | cria o provider Google AI Studio, se ainda não existir | sim, com backup |
| `nimsync init --profile custom --provider <id> --base-url <url> --key-env <VAR>` | registra qualquer gateway OpenAI-compatible | sim, com backup |
| `nimsync check` | relatório de **todos** os providers configurados (grátis primeiro) | **nunca** |
| `nimsync check --provider groq` | relatório de um provider específico | **nunca** |
| `nimsync update --provider <id>` | aplica mudanças em um provider (prompts se TTY) | sim, com backup |
| `nimsync update --provider <id> --yes --all` | remove mortos + adiciona todos os novos chat elegíveis | sim, com backup |
| `nimsync update --provider <id> --yes` | conservador: remove só mortos confirmados | sim, com backup |
| `nimsync update --provider <id> --dry-run` | prévia da config resultante | não |
| `nimsync add <id...>` | adiciona modelo(s) **por ID** (sonda antes; metadados do models.dev) | sim, com backup |
| `nimsync remove <id...>` | remove modelo(s) **por ID** (vivo ou morto) e limpa a proveniência | sim, com backup |
| `nimsync refresh-meta` | atualiza `limit.context/output` e `variants` dos modelos configurados | sim, com backup |
| `nimsync restore --list` | lista os backups `.bak-nimsync-<ts>` (data, tamanho, contagem de modelos) | não |
| `nimsync restore --latest` | restaura um backup (antes, cria backup do estado atual) | sim, com backup |
| `nimsync reset` | alias de `restore` | sim, com backup |
| `nimsync uninstall --provider <id>` | remove o bloco do provider + proveniência (e desregistra perfil custom) | sim, com backup |
| `nimsync list` | origem e marcador dos modelos configurados | não |
| `nimsync doctor` | request mínima por modelo configurado (chave, latência, rota/alias); a linha de cada modelo sai conforme ele responde | não |
| `nimsync doctor --fix-keys nvidia` | modelos sem chave passam a usar a chave padrão do provider (o override do modelo é removido) | sim, com backup |
| `nimsync doctor --fix-keys empty` | declara os nomes de chave ausentes como exports vazios no `~/.zshrc` (você preenche) | sim (`~/.zshrc`) |
| `nimsync-stats` | downloads do GitHub Releases, stars/forks e métricas de adoção no AUR | não |

Flags: `--profile <nvidia|google|groq|openrouter|aihubmix|custom>` · `--config <path>` · `--provider <id>` · `--refresh` · `--include-paid` · `--json` · `--dry-run` · `--yes` · `--all` · `--no-probe` · `--allow-lower` · `--timeout-ms <n>` · `--backup <id>` · `--latest` · `--list` · `--fix-keys <nvidia\|empty>`. O perfil default é `nvidia`; `--provider <id>` também infere o perfil automaticamente.

> `--json` sempre imprime o **plano** e nunca escreve; use `--yes` para aplicar sem a pergunta interativa.

### Começando (grátis primeiro)

```bash
nimsync providers        # ver tiers, chaves e o que falta
nimsync init            # wizard: provedores grátis primeiro, com instruções da chave
nimsync check           # relatório de todos os providers configurados (somente leitura)
nimsync update --provider google --yes --all
```

O wizard nunca escreve antes de você ter a chave: ele lista os provedores gratuitos, mostra onde criar a chave e diz exatamente qual linha `export` adicionar no `~/.zshrc`.

### Configuração por provider

```bash
export GOOGLE_API_KEY="AIza..."   # https://aistudio.google.com/apikey
nimsync init --profile google
nimsync check --provider google --refresh
nimsync update --provider google --yes --all
```

Os blocos gerados respeitam o package nativo de cada provider:

- Google AI Studio → `package: "aisdk:@ai-sdk/google"` (sem `baseURL`)
- Groq → `package: "aisdk:@ai-sdk/openai-compatible"` + `settings.baseURL: "https://api.groq.com/openai/v1"`
- OpenRouter → `package: "aisdk:@openrouter/ai-sdk-provider"` (sem `baseURL`)
- AIHubMix → `package: "aisdk:@ai-sdk/openai-compatible"` + `settings.baseURL: "https://aihubmix.com/v1"`

Os nomes gerenciados recebem o marcador do provider (` ·NIM`, ` ·GEM`, ` ·GROQ`, ` ·OR`, ` ·MIX`) para você identificá-los no `/models` do OpenCode; a proveniência fica em `~/.local/state/nimsync/managed.json`, e renomeações manuais são respeitadas.

### Modelos pagos (opt-in)

```bash
nimsync check --provider openrouter --include-paid
nimsync update --provider openrouter --yes --all --include-paid
```

Candidatos pagos recebem a tag `[$]`. Provedores freemium nunca misturam rotas pagas na whitelist gratuita sem opt-in explícito.

### Providers custom (qualquer gateway OpenAI-compatible)

```bash
nimsync init --profile custom \
  --provider meugateway \
  --base-url https://meugateway.example/v1 \
  --key-env MEUGATEWAY_API_KEY \
  --marker " ·GW"
```

Perfis custom ficam em `~/.local/state/nimsync/profiles.json`, são tratados como `paid` (só com opt-in) e aparecem em `nimsync providers`, `nimsync check` e `nimsync update` como qualquer provider built-in.

### CRUD manual (por ID)

O `update` só oferece o que *descobriu* no catálogo e só remove o que *provou* estar morto. Os comandos abaixo dão controle direto:

```bash
# add por ID — a sonda precisa confirmar a rota (404/410 = recusado, timeout = recusado)
nimsync add fastino/gliner2-pii --provider nvidia-nim
nimsync add fastino/gliner2-pii --provider nvidia-nim --no-probe   # emergência: sem sonda e sem chave

# remove por ID — vivo ou morto; a proveniência é limpa e ele pode voltar a ser oferecido
nimsync remove moonshotai/kimi-k3.1-pro --provider nvidia-nim

# refresh-meta — limites e variants de reasoning, nunca o nome que você digitou
nimsync refresh-meta --provider nvidia-nim                 # mostra o diff e pergunta
nimsync refresh-meta --provider nvidia-nim --allow-lower   # permite também REDUZIR limites

# restore — volta a um backup anterior (reversível: o estado atual é salvo antes)
nimsync restore --list
nimsync restore --latest

# uninstall de um provider inteiro (bloco na config + proveniência + perfil custom)
nimsync uninstall --provider aihubmix
```

Regras embutidas nesses comandos:

- O `add` sonda primeiro: `404/410` = recusado, timeout/fila = recusado ("rode de novo"), `403 saldo insuficiente` = entra com aviso (você pediu aquele ID explicitamente), `429` = entra (vivo, com cota).
- O `remove` nunca toca em modelos que você não nomeou; modelos fora do registro de proveniência são marcados como *manuais* antes da remoção.
- O `refresh-meta` só mexe em `limit.context`, `limit.output` e `variants`. Renomeações manuais e `settings` por modelo (credenciais) ficam intactos, e os limites só **aumentam** sem `--allow-lower`.
- O `restore` valida que o backup parseia e tem a chave `providers`; se algo estiver errado, o estado atual é recolocado.
- O `uninstall` nunca mexe na sua chave no `~/.zshrc` — ela continua sendo sua.

### Chaves faltando (`doctor --fix-keys`)

Um modelo pode sobrescrever a chave do provider com a sua própria `settings.apiKey` (ex.: `{env:NVIDIA_KEY_GLM_53_FLASH}`). Quando essa env não existe — nem em `process.env` nem no `~/.zshrc` — o `doctor` reporta `sem chave` (ausente) ou `vazia` (declarada, mas sem valor), em vez de estourar um erro genérico. Duas saídas:

```bash
nimsync doctor --fix-keys nvidia   # o modelo passa a usar a chave padrão do provider:
                                   # o override do modelo que não resolve é removido (com backup)
nimsync doctor --fix-keys empty    # declara `export NOME=""` no ~/.zshrc para cada nome
                                   # ausente — você preenche os valores
```

Os dois modos mostram o plano antes de escrever (`--dry-run` para conferir, `--yes` para pular a pergunta) e depois testam de novo os modelos afetados. No fim, o doctor lista os **nomes** das chaves com o estado de cada uma e os que já existem no `~/.zshrc` — os valores saem sempre mascarados (`nvapi-…LEK3`), nunca completos.

- `nvidia` é o conserto rápido quando a chave do provider funciona: qualquer override apontando para uma env ausente é removido e o modelo herda a chave do provider (`NVIDIA_API_KEY`, no caso da NVIDIA). Se a chave do próprio provider estiver faltando, o `empty` é sugerido — tirar o override não ajudaria.
- `empty` só adiciona nomes que ainda não existem: nada é sobrescrito e nenhum valor é inventado. Preencha e recarregue com `source ~/.zshrc` (ou reinicie o daemon do OpenCode, que resolve `{env:...}` na inicialização).

### Estatísticas de adoção e downloads

Execute `nimsync-stats` para ver downloads do GitHub Releases (total e por asset), stars/forks do repositório e votos/popularidade/out-of-date no AUR. Use `nimsync-stats --watch` para atualizar a cada 60 segundos. O comando requer `gh` (GitHub CLI), `jq` e `curl`.

Em um checkout do código-fonte, você também pode usar `bun run stats`.

## Como decide

### Fontes de descoberta

1. `/v1/models` da sua conta (a chave define o que você enxerga).
2. `models.dev/api.json`, catálogo por provider: limites, `reasoning_effort`, `tool_call`, custo e status.
3. Cards do `build.nvidia.com` — **somente NVIDIA** (Free Endpoint e `Deprecation in Nd`).
4. **Sondagem** — o árbitro. Listagem nunca é veredito sozinha.

### Classificação

- **NOVO** — elegível/gratuito, fora da config, com sondagem viva e características de chat.
- **MORTO** — sondagem confirmou: `404`/`410` (NVIDIA, Groq, Google, OpenRouter, custom) ou `404 model_retired` / `400 no_available_channel` (AIHubMix).
- **PAGO** — rota presente ou `403` de saldo insuficiente; não entra na whitelist gratuita e nunca é removido como morto.
- **COTA** — `429`: o modelo está vivo, mas o free tier está com rate-limit; nunca é removido.
- **DEPRECANDO** — badge do site, `status: deprecated` no models.dev, ou sunset (fora da listagem mas ainda responde).
- **INCONCLUSIVO** — timeout/fila/rede; **nunca causa remoção automática**.

## Garantias de segurança

- Backup `opencode.jsonc.bak-nimsync-<timestamp>` antes de qualquer escrita.
- Edição cirúrgica do JSONC: **seus comentários são preservados**.
- Validação das mudanças com **rollback automático** do backup se a validação falhar.
- `init` é idempotente e nunca sobrescreve um provider existente.
- Somente o mapa `models` do provider selecionado é alterado pelo `update`.
- Sondagem antes de remover: modelo que ainda responde não é removido.
- Timeout e rate-limit nunca removem nada.
- O `restore` é reversível: o estado atual é salvo antes do arquivo antigo voltar.
- O `uninstall` remove o bloco do provider, a proveniência e (em perfil custom) o registro — nunca a sua chave de API.
- O `doctor --fix-keys` ou remove uma `settings.apiKey` de modelo (que passa a usar a chave do provider) ou adiciona linhas `export NOME=""` vazias no `~/.zshrc` — nunca inventa, sobrescreve ou imprime um valor de chave.
- Proveniência separada por provider em `~/.local/state/nimsync/managed.json` (`aihubmix:<id>`; entradas NVIDIA legadas continuam sem prefixo; providers custom usam `custom:<provider-id>:<id>`); perfis custom em `~/.local/state/nimsync/profiles.json`.

## Releases e versionamento

Consulte o [changelog em português](CHANGELOG.pt-BR.md) ([English version](CHANGELOG.md)).

[SemVer 2.0.0](https://semver.org/lang/pt-BR/) — MAJOR quebra interface, MINOR adiciona feature, PATCH corrige. Commits no formato [Conventional Commits](https://www.conventionalcommits.org/pt-br/).

```bash
bun run release patch   # 0.1.0 -> 0.1.1: bump, tag, build, GitHub Release
bun run release minor   # 0.1.0 -> 0.2.0
```

Toda tag `v*.*.*` também dispara `.github/workflows/publish-npm.yml`. O workflow instala as dependências, valida o código e a versão da tag, inspeciona o pacote e publica no npm com provenance usando o secret `NPM_TOKEN` do repositório. As versões da tag e do `package.json` precisam ser iguais.

## Desenvolvimento

```bash
bun install
bun run typecheck
bun src/index.ts providers
bun src/index.ts check --refresh
bun src/index.ts check --provider aihubmix --refresh
```

Notas de engenharia:

- O build.nvidia.com **varia o SSR conforme o browser/UA** — o scraper tenta Firefox, depois Chrome, e por último extrai slugs do payload RSC (`self.__next_f`).
- IDs pontuados (`glm-5.3-flash`) vs slugs do site (`glm-5-3-flash`): comparação por chave normalizada (lowercase, sem `[-._]`).
- Caches em `~/.cache/nimsync/` (TTL 6h), um arquivo por catálogo de provider. Resultados vazios não são cacheados.
- A sondagem usa request mínima real. O `doctor` também mostra quando o provider serve um alias (o campo `model` da resposta difere do ID solicitado).

## Roadmap

- [x] Pacote AUR (`nimsync-bin`, binários do GitHub Release)
- [x] Gerenciador multi-provider (grátis primeiro: Google AI Studio, Groq, OpenRouter, gateways custom)
- [x] CRUD completo por ID (`add`, `remove`, `refresh-meta`, `restore`/`reset`, `uninstall`)
- [ ] GitHub Actions para release automatizado no tag push
- [ ] Timer systemd semanal + notificação de pendências

## Licença

MIT
