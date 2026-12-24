# Contributing to HoV Router

Welcome to HoV Router (formerly hov-router)! We're thrilled that you're interested in contributing to our Claude load balancer project. This document provides guidelines and instructions for contributing to the project.

## Table of Contents

1. [Welcome & Code of Conduct](#welcome--code-of-conduct)
2. [Development Setup](#development-setup)
3. [Project Structure](#project-structure)
4. [Coding Standards](#coding-standards)
5. [Commit Message Format](#commit-message-format)
6. [Pull Request Process](#pull-request-process)
7. [Testing Guidelines](#testing-guidelines)
8. [Documentation Standards](#documentation-standards)
9. [Adding New Features Checklist](#adding-new-features-checklist)
10. [Release Process](#release-process)
11. [Common Development Tasks](#common-development-tasks)

## Welcome & Code of Conduct

First off, thank you for considering contributing to HoV Router! We welcome contributions from everyone, regardless of their background or experience level.

### Our Pledge

We are committed to providing a welcoming and inspiring community for all. We pledge to:

- Be respectful and inclusive in our language and actions
- Welcome newcomers and help them get started
- Respect differing viewpoints and experiences
- Show empathy towards other community members
- Focus on what is best for the community and the project

### Expected Behavior

- Use welcoming and inclusive language
- Be respectful of differing viewpoints and experiences
- Gracefully accept constructive criticism
- Focus on what is best for the community
- Show empathy towards other community members

### Unacceptable Behavior

- Harassment, discrimination, or personal attacks
- Trolling, insulting/derogatory comments, and personal or political attacks
- Public or private harassment
- Publishing others' private information without explicit permission
- Other conduct which could reasonably be considered inappropriate

## Development Setup

### Prerequisites

Before you begin, ensure you have the following installed:

- **Bun** >= 1.2.8 (required): Install from [bun.sh](https://bun.sh)
- **Git**: For version control
- **SQLite**: Comes bundled with Bun, no separate installation needed

**Note**: Node.js is not required as the project uses Bun exclusively.

### Cloning and Installing

1. **Fork the repository** on GitHub

2. **Clone your fork**:
   ```bash
   git clone https://github.com/YOUR_USERNAME/hov-router.git
   cd hov-router
   ```

3. **Add the upstream remote**:
   ```bash
   git remote add upstream https://github.com/StartupBros-com/hov-router.git
   ```

4. **Install dependencies**:
   ```bash
   bun install
   ```

5. **Build the dashboard and CLI** (required before first run):
   ```bash
   bun run build
   ```

   **Important**: You must run this build step at least once before starting the server. The `bun run build` command builds the web dashboard and CLI components. Without this step, the dashboard files won't be available when you start the server.

6. **Verify the installation**:
   ```bash
   # Run type checking
   bun run typecheck

   # Run linting
   bun run lint

   # Run formatting
   bun run format
   ```

### Environment Variables (Optional)

The following environment variables can be used during development:

- `LB_STRATEGY` - Override the default load balancing strategy
- `CLIENT_ID` - Set a custom OAuth client ID
- `RETRY_ATTEMPTS` - Number of retry attempts for failed requests
- `RETRY_DELAY_MS` - Delay between retry attempts in milliseconds

**Note**: Most configuration is handled through the config file and CLI. Environment variables are optional overrides.

### Running the Development Environment

**First time setup**: Make sure you've run `bun run build` at least once (see step 5 above).

```bash
# Start the server with hot reload
bun run dev:server

# In another terminal, run the CLI from source
bun run cli
```

**Note**: The server serves the dashboard bundle that `bun run build:dashboard` writes to `packages/dashboard-web/dist/`, and the dashboard calls the API on the same origin, so there is no standalone dashboard dev server. After changing dashboard code, re-run `bun run build:dashboard` and restart the server. Run `bun run build:cli` to rebuild the compiled CLI binary.

### Running Tests

Tests use Bun's built-in test runner. Most live beside the code they test, as `*.test.ts` files or in `__tests__/` directories; a few cross-package suites live under `tests/`.

```bash
# Run one test file (preferred while iterating)
bun test packages/core/src/__tests__/errors.test.ts

# Run every test in a package
bun test packages/core

# Run all tests
bun test
```

Run changed suites one file at a time: a full `bun test` batch can show cross-file mock-isolation failures that do not occur when a file runs alone. In a fresh checkout or worktree, run `bun run build:cli` once first; it generates the gitignored database worker modules some suites import.

### Important Post-Change Commands

After making any code changes, always run these commands before committing:

```bash
# Fix linting issues
bun run lint

# Check for type errors
bun run typecheck

# Format code
bun run format
```

### Bumping the Bun toolchain

`.bun-version` is the single source of truth: every CI workflow that installs Bun reads it via
`bun-version-file` and asserts the installed `bun --version` matches (#321).

`.bun-version` alone does not decide which Bun builds a binary. `bun-plugin-tailwind`
peer-depends on `bun`, so `bun install` links the npm `bun` package into `node_modules/.bin`,
and `bun run` puts that first on `PATH`. Every nested `bun` in a package script therefore runs
it, including the `bun build --compile` that embeds a runtime in every binary we ship. The root
`package.json` pins it with an exact `devDependencies.bun`. It must be a devDependency:
`overrides` does not reach an auto-installed peer, which is how `bun.lock` sat at 1.3.11 through
earlier bumps (#491).

To bump, in one PR:

1. Edit `.bun-version` to the exact new version.
2. Set `devDependencies.bun` in the root `package.json` to the same version.
3. Set `ARG BUN_VERSION` in the `Dockerfile` and `constraints.bun` in `renovate.json` to the
   same version. Renovate rewrites `bun.lock` with the Bun that `constraints.bun` names; without
   it, Renovate would use the newest release that `engines.bun` allows.
4. Run `bun install` to move `bun.lock`'s `bun@` and `@oven/bun-*` entries. Review the lock
   diff, since a non-frozen install also re-resolves `latest` specifiers such as `@types/bun`.
5. Run `bun test tests/bun-toolchain-pin.test.ts packages/core/src/dockerfile-provenance.test.ts`.
   They fail unless every pin agrees.

The merge gate on that PR is the proof the new version passes. `scripts/deploy-hov-router.sh` then
refuses any build whose toolchain or embedded runtime (`BUN_BE_BUN=1 <binary> --version`)
differs from `.bun-version`. Never restore `bun-version: latest` in a workflow: the pin test
fails the gate if it comes back.

### Repository Agent Instructions

The root `AGENTS.md` file is the canonical repository policy for agents working with the codebase. The root `CLAUDE.md` file imports `AGENTS.md` instead of maintaining a duplicate full copy.

When contributing, document major architectural changes or new patterns in `AGENTS.md` to help future agent-assisted development.

## Project Structure

HoV Router is organized as a Bun monorepo with clear separation of concerns:

```
hov-router/
├── apps/                    # Deployable applications
│   ├── cli/                # Command-line interface
│   └── server/            # Main HTTP server
├── packages/              # Shared libraries
│   ├── cli-commands/      # CLI command implementations
│   ├── config/            # Configuration management
│   ├── core/              # Core utilities and types
│   ├── core-di/           # Dependency injection
│   ├── dashboard-web/     # React dashboard
│   ├── database/          # SQLite operations
│   ├── http-api/          # REST API handlers
│   ├── load-balancer/     # Load balancing strategies
│   ├── logger/            # Logging utilities
│   ├── providers/         # AI provider integrations
│   ├── proxy/             # Request proxy logic
│   └── types/             # Shared TypeScript types
├── docs/                  # Documentation
├── biome.json            # Linting and formatting config
├── package.json          # Root workspace configuration
└── tsconfig.json         # TypeScript configuration
```

### Key Directories

- **`apps/`**: Contains all deployable applications. Each app has its own `package.json` and can be built independently.
- **`packages/`**: Shared code that multiple apps depend on. These are internal packages linked via Bun workspaces.
- **`docs/`**: Project documentation including architecture, data flow, and this contributing guide.

### Package Naming Convention

- Apps: Simple names (e.g., `server`, `cli`)
- Packages: Prefixed with `@hov-router/` (e.g., `@hov-router/core`, `@hov-router/database`)

New names use HoV Router naming: `hov-router`, `HOV_ROUTER_*`, `x-hov-router-*` and `@hov-router/*`. Do not add a `ccflare` name. Release 8.0.0 renamed the inherited ones ([#1056](https://github.com/StartupBros-com/hov-router/issues/1056)) and refuses them at startup.

## Coding Standards

We use Biome for both linting and formatting to maintain consistent code quality across the project.

### TypeScript Style Guide

1. **Type Safety**
   - Always use explicit types for function parameters and return values
   - Avoid using `any` - use `unknown` if the type is truly unknown
   - Prefer interfaces over type aliases for object shapes
   - Use const assertions for literal types

   ```typescript
   // Good
   interface Account {
     id: string;
     name: string;
     priority: number;
   }
   
   function getAccount(id: string): Account | null {
     // ...
   }
   
   // Bad
   function getAccount(id: any) {
     // ...
   }
   ```

2. **Async/Await**
   - Always use async/await instead of promises
   - Handle errors with try/catch blocks
   - Use Promise.all for concurrent operations

   ```typescript
   // Good
   async function fetchData() {
     try {
       const [accounts, requests] = await Promise.all([
         getAccounts(),
         getRequests()
       ]);
       return { accounts, requests };
     } catch (error) {
       logger.error('Failed to fetch data', error);
       throw error;
     }
   }
   ```

3. **Error Handling**
   - Create custom error classes for domain-specific errors
   - Always include context in error messages
   - Use error boundaries in React components

4. **Naming Conventions**
   - Use camelCase for variables and functions
   - Use PascalCase for types, interfaces, and classes
   - Use UPPER_SNAKE_CASE for constants
   - Prefix boolean variables with `is`, `has`, or `should`

   ```typescript
   const MAX_RETRIES = 3;
   const isRateLimited = true;
   
   interface AccountStatus {
     hasValidToken: boolean;
     isActive: boolean;
   }
   ```

### Biome Linting Rules

Our Biome configuration enforces:

- Tab indentation (not spaces)
- Double quotes for strings
- Organized imports (automatic with `organizeImports: "on"`)
- All recommended Biome rules
- Consistent code formatting

Run linting and auto-fix issues with:
```bash
bun run lint
```

**Note**: The lint command includes `--write --unsafe` flags which will automatically fix issues where possible.

### Import Conventions

1. **Import Order** (automatically organized by Biome):
   - External packages
   - Internal packages (`@hov-router/*`)
   - Relative imports
   - Type imports

2. **Path Aliases**:
   - Use package imports for cross-package dependencies
   - Use relative imports within the same package
   - Avoid circular dependencies

   ```typescript
   // Good
   import { Database } from '@hov-router/database';
   import { LoadBalancer } from '@hov-router/load-balancer';
   import { formatDate } from './utils';
   import type { Account } from '@hov-router/types';
   
   // Bad
   import { Database } from '../../../packages/database/src';
   ```

## Commit Message Format

We follow the [Conventional Commits](https://www.conventionalcommits.org/) specification for our commit messages.

### Format

```
<type>(<scope>): <subject>

<body>

<footer>
```

### Types

- **feat**: A new feature
- **fix**: A bug fix
- **docs**: Documentation only changes
- **style**: Changes that don't affect code meaning (formatting)
- **refactor**: Code change that neither fixes a bug nor adds a feature
- **perf**: Performance improvements
- **test**: Adding or updating tests
- **build**: Changes to build system or dependencies
- **ci**: Changes to CI configuration
- **chore**: Other changes that don't modify src or test files

### Scope

The scope should be the package or app name:
- `server`, `cli`
- `core`, `database`, `proxy`, `load-balancer`, etc.

### Examples

```bash
feat(load-balancer): improve session persistence

Enhances the session-based strategy to better handle failover scenarios
while maintaining session affinity. This reduces rate limit occurrences
and improves overall reliability.

Refs #123

---

fix(proxy): handle token refresh race condition

Multiple concurrent requests were causing token refresh stampedes.
Added mutex to ensure only one refresh happens at a time.

---

docs(contributing): add testing guidelines section

---

refactor(database): extract migration logic to separate module

This improves testability and makes the migration system more modular.

BREAKING CHANGE: Database.migrate() method signature has changed
```

## Pull Request Process

### Before Creating a PR

1. **Sync with upstream**:
   ```bash
   git fetch upstream
   git checkout main
   git merge upstream/main
   ```

2. **Create a feature branch**:
   ```bash
   git checkout -b feature/your-feature-name
   # or
   git checkout -b fix/bug-description
   ```

### Branch Naming

Use descriptive branch names with prefixes:
- `feature/` - New features
- `fix/` - Bug fixes
- `docs/` - Documentation updates
- `refactor/` - Code refactoring
- `test/` - Test additions/updates
- `perf/` - Performance improvements

Examples:
- `feature/add-openai-provider`
- `fix/rate-limit-detection`
- `docs/update-api-endpoints`

### PR Template

When creating a PR, include:

```markdown
## Description
Brief description of what this PR does.

## Type of Change
- [ ] Bug fix (non-breaking change which fixes an issue)
- [ ] New feature (non-breaking change which adds functionality)
- [ ] Breaking change (fix or feature that would cause existing functionality to not work as expected)
- [ ] Documentation update

## Changes Made
- List specific changes made
- Include relevant code snippets if helpful
- Mention any dependencies added or removed

## Testing
- [ ] I have run `bun run lint` and fixed all issues
- [ ] I have run `bun run format` to format the code
- [ ] I have run `bun run typecheck` and fixed all type errors
- [ ] I have added tests that prove my fix is effective or that my feature works
- [ ] New and existing unit tests pass locally with my changes

## Screenshots (if applicable)
Add screenshots for UI changes.

## Checklist
- [ ] My code follows the style guidelines of this project
- [ ] I have performed a self-review of my own code
- [ ] I have commented my code, particularly in hard-to-understand areas
- [ ] I have made corresponding changes to the documentation
- [ ] My changes generate no new warnings
- [ ] Any dependent changes have been merged and published

## Related Issues
Refs #(issue number)
```

Use `Refs`, not `Closes` or `Fixes`: merging never deploys this project, so a closing keyword would close the issue before the fix is live. A maintainer closes the issue once the fix is live and, if someone outside the project reported it, that reporter confirms it works for them.

### Review Process

1. **Manual Checks**: Run `bun run lint`, `bun run typecheck`, and `bun run format` locally
2. **Code Review**: A maintainer may review; `main` requires the two checks below, not an approving review
3. **Testing**: Reviewer may ask for additional tests or manual testing
4. **Documentation**: Ensure docs are updated if needed
5. **Merge**: A maintainer merges a PR from outside the project with a merge commit, so your commits and authorship stay in history; maintainers' own PRs are squash-merged

**Note**: Every pull request runs two required checks, `managed-routing-foundation` (`.github/workflows/managed-routing-postgres.yml`, which splits the test files over 8 machines and passes only when every part does) and `prepare` (`.github/workflows/prepare-router-artifacts.yml`). A branch need not be up to date with `main` to merge; both checks run again on `main` after each merge. `prepare` also fails a pull request whose squash commit release-please cannot parse, and re-runs when you edit the title or description ([how to fix it](hov-router-releases.md#squash-commits-release-please-can-parse)). Run the local checks above before pushing. The repository has no PR template file; follow the template in this guide.

### After PR is Merged

1. Delete your feature branch
2. Update your local main branch
3. Celebrate! 🎉

## Testing Guidelines

See [Running Tests](#running-tests) for how to run them.

### Test Structure

Tests live beside the code they test, either as `*.test.ts` files next to the module or in a `__tests__/` directory:

```
packages/core/
├── src/
│   ├── index.ts
│   ├── index.test.ts
│   ├── utils.ts
│   └── utils.test.ts
└── package.json
```

### Writing Tests

1. **Unit Tests**
   - Test individual functions and classes
   - Mock external dependencies
   - Aim for high code coverage
   - Use descriptive test names

   ```typescript
   import { describe, it, expect, mock } from 'bun:test';
   import { calculateAccountPriority } from './utils';
   
   describe('calculateAccountPriority', () => {
     it('should return priority 0 for primary accounts', () => {
       const account = { priority: 0, name: 'primary-account' };
       expect(calculateAccountPriority(account)).toBe(0);
     });

     it('should return priority 50 for medium priority accounts', () => {
       const account = { priority: 50, name: 'medium-priority-account' };
       expect(calculateAccountPriority(account)).toBe(50);
     });
   });
   ```

2. **Integration Tests**
   - Test interactions between modules
   - Use real database for database tests
   - Test API endpoints end-to-end

3. **E2E Tests** (when implemented)
   - Test complete user workflows
   - Use real browser for dashboard tests
   - Test CLI commands

### Test Best Practices

- Write tests before fixing bugs (regression tests)
- Keep tests focused and independent
- Use meaningful assertions
- Clean up test data after tests
- Use test fixtures for complex data

## Documentation Standards

### Code Documentation

1. **JSDoc Comments**
   - Document all public APIs
   - Include parameter descriptions
   - Add usage examples

   ```typescript
   /**
    * Selects the best account for handling a request based on the configured strategy.
    * 
    * @param accounts - List of available accounts
    * @param strategy - Load balancing strategy to use
    * @returns The selected account or null if no accounts are available
    * 
    * @example
    * const account = selectAccount(accounts, 'session');
    * if (account) {
    *   await forwardRequest(account, request);
    * }
    */
   export function selectAccount(
     accounts: Account[], 
     strategy: LoadBalancingStrategy
   ): Account | null {
     // ...
   }
   ```

2. **README Files**
   - Each package should have a README
   - Include installation, usage, and API docs
   - Add examples and common patterns

3. **Architecture Documentation**
   - Update `/docs` when adding major features
   - Include diagrams for complex flows
   - Document design decisions

### Documentation Checklist

- [ ] All public APIs have JSDoc comments
- [ ] Complex algorithms have explanatory comments
- [ ] Package README is updated
- [ ] Architecture docs reflect changes
- [ ] Examples are tested and working

## Adding New Features Checklist

When adding a new feature, follow this checklist:

### 1. Planning Phase
- [ ] Create an issue describing the feature
- [ ] Discuss implementation approach with maintainers
- [ ] Identify which packages will be affected
- [ ] Consider backward compatibility

### 2. Implementation Phase
- [ ] Create feature branch from latest main
- [ ] Implement feature following coding standards
- [ ] Add unit tests (aim for >80% coverage)
- [ ] Add integration tests if applicable
- [ ] Update TypeScript types
- [ ] Handle errors gracefully

### 3. Documentation Phase
- [ ] Add JSDoc comments to new functions
- [ ] Update package README if needed
- [ ] Update architecture docs for significant changes
- [ ] Add usage examples

### 4. Testing Phase
- [ ] Run all tests locally
- [ ] Test manually in development environment
- [ ] Test with different configurations
- [ ] Verify no performance regressions

### 5. Review Phase
- [ ] Self-review your code
- [ ] Run linting and formatting
- [ ] Ensure all CI checks pass
- [ ] Create PR with detailed description

### 6. Post-Merge Phase
- [ ] Monitor for any issues
- [ ] Update related issues
- [ ] Help with any user questions

## Release Process

### Version Management

We use semantic versioning (SemVer):
- **Major** (X.0.0): Breaking changes
- **Minor** (0.X.0): New features (backward compatible)
- **Patch** (0.0.X): Bug fixes

### Release Workflow

Release-please drafts each release, and nothing publishes one automatically. Never edit a version number, write `CHANGELOG.md` entries or push a release tag by hand.

1. Give each commit a conventional prefix (see [Commit Message Format](#commit-message-format)). The prefix decides the next version: `fix:` gives a patch, `feat:` a minor, and `!` or a `BREAKING CHANGE` footer a major. `docs:`, `chore:`, `test:` and `style:` alone produce no release.
2. After the foundation gate passes on `main`, release-please keeps one release pull request open with the next version and its `CHANGELOG.md` entries.
3. Merging that pull request tags the release and stages a verified **draft** GitHub release. Each verified draft is published as it is cut, after the [pre-publish checks](hov-router-releases.md#publishing-a-verified-draft); a new major version waits for the operator's go.

The full policy is in [HoV Router release automation](hov-router-releases.md).

### Emergency Patches

Land the fix on `main` as a `fix:` pull request with an expedited review. release-please then proposes it as a patch release like any other change.

## Getting Help

If you need help:

1. **Documentation**: Check the `/docs` folder
2. **Issues**: Search existing issues
3. **Discussions**: Start a GitHub discussion
4. **Discord**: Join our community (if applicable)

## Recognition

Contributors are recognized in:
- GitHub contributors page
- Release notes
- Project README (for significant contributions)

## Common Development Tasks

### Working with the CLI

The CLI functionality provides explicit commands for all operations. Use `bun run cli` with command-line flags:

```bash
# If the hov-router command is not installed globally, use:
# bun run cli [options]
# or build and run with: bun run hov-router

# Add a new account
bun run cli --add-account <name> --mode <claude-oauth|console|zai|openai-compatible> --priority <number>

# List all accounts
bun run cli --list

# Remove an account
bun run cli --remove <name>

# Pause/resume accounts
bun run cli --pause <name>
bun run cli --resume <name>

# Reset usage statistics
bun run cli --reset-stats

# Clear request history
bun run cli --clear-history

# View statistics (JSON output)
bun run cli --stats

# Analyze database performance
bun run cli --analyze

# Start server with dashboard
bun run cli --serve --port 8080
# or simply:
bun start

# Show help
bun run cli --help
```

### Running the Server

```bash
# Start the production server (port 8080)
bun run server
# or
bun run start
# or
bun start

# Start the server with hot reload
bun run dev:server
```

### Working with the Dashboard

```bash
# Build the dashboard (the server serves this bundle; restart it after a rebuild)
bun run build:dashboard
```

### Working with the CLI

```bash
# Run the CLI application
bun run cli
# or (builds first, then runs)
bun run hov-router

# Build the CLI
bun run build:cli
```

### Building for Production

```bash
# Build all applications
bun run build

# Build specific applications
bun run build:dashboard
bun run build:cli
```

### Troubleshooting Common Issues

1. **TypeScript errors**: Run `bun run typecheck` to identify issues
2. **Formatting issues**: Run `bun run format` to auto-fix
3. **Import errors**: Ensure you're using workspace imports (`@hov-router/*`) for cross-package dependencies
4. **Database issues**: The SQLite database is created automatically in the data directory

Thank you for contributing to HoV Router! Your efforts help make Claude AI more accessible to everyone.
