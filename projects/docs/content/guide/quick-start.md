# Quick start

This tutorial runs the [Faimulus sample app](https://github.com/faimulus/faimulus-sample-app), a complete local application with a browser UI, backend gateway, Faimulus workspace, and mock MCP service.

## Prerequisites

Install [Git](https://git-scm.com/downloads) and [Docker Desktop](https://www.docker.com/products/docker-desktop/). Docker Desktop includes Docker Compose.

Verify that they are available:

```bash
git --version
docker --version
docker compose version
```

## Start the sample app

Clone the repository and create your local environment file:

```bash
git clone https://github.com/faimulus/faimulus-sample-app.git
cd faimulus-sample-app
cp .env.example .env
```

The **Mock weather** workflow uses a model to select and call the mock weather tool. To configure it:

1. Sign in to [OpenRouter](https://openrouter.ai/).
2. Open [API Keys](https://openrouter.ai/settings/keys), select **Create Key**, and copy the generated key.
3. Open `.env` and set `OPENROUTER_API_KEY` to the copied value.

Keep the key private and do not commit your `.env` file.

Start the application:

```bash
docker compose up --build
```

Wait for the services to become ready, then open [http://localhost:8080](http://localhost:8080).

## Run a workflow

In the application, select **Mock weather** and run it. The workflow calls the deterministic `get_weather` tool exposed by the bundled mock MCP server and displays the result.

To stop the application, press `Ctrl+C` in the terminal running Docker Compose.

For configuration options, development commands, and details about the included workflows and services, see the [sample app README](https://github.com/faimulus/faimulus-sample-app#readme).
