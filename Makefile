# ivitals dashboard commands.
#
# Safety: `clean` only removes dashboard build artifacts. It never touches
# data/, which is the daemon's read-only source of truth.

DASHBOARD := dashboard

.PHONY: install dev build start start-bg stop clean collector-start collector-stop winrm-install winrm-bootstrap

install:
	cd $(DASHBOARD) && bun install

dev:
	cd $(DASHBOARD) && bun run dev

build: clean
	cd $(DASHBOARD) && bun run build

start:
	cd $(DASHBOARD) && bun run start

# Detached production server that survives the launching terminal.
start-bg: build
	@cd $(DASHBOARD) && setsid nohup env NODE_ENV=production bun src/server.ts > ivitals.log 2>&1 & echo $$! > $(DASHBOARD)/ivitals.pid
	@sleep 1
	@echo "dashboard started (pid $$(cat $(DASHBOARD)/ivitals.pid)); log: $(DASHBOARD)/ivitals.log"

stop:
	@if [ -f $(DASHBOARD)/ivitals.pid ]; then \
		kill $$(cat $(DASHBOARD)/ivitals.pid) 2>/dev/null || true; \
		rm -f $(DASHBOARD)/ivitals.pid; \
		echo "dashboard stopped"; \
	else \
		echo "no pidfile; use: pkill -f 'bun src/server.ts'"; \
	fi

clean:
	@echo "removing dashboard build artifacts only (data/ is untouched)"
	rm -rf $(DASHBOARD)/dist

collector-start:
	@pgrep -f '^./target/release/ivitals$$' >/dev/null && echo "collector already running" || (setsid nohup ./target/release/ivitals > ivitals.log 2>&1 &)
	@sleep 1
	@pgrep -f '^./target/release/ivitals$$' > ivitals.pid && echo "collector pid $$(cat ivitals.pid); log: ivitals.log"

winrm-bootstrap:
	@test -n "$(HOST)" -a -n "$(PASSWORD_FILE)" || (echo "usage: make winrm-bootstrap HOST=... PASSWORD_FILE=... [WINRM_USER=Administrator]"; exit 1)
	.winrm-venv/bin/python scripts/windows/bootstrap_winrm.py --host "$(HOST)" --user "$(or $(WINRM_USER),Administrator)" --password-file "$(PASSWORD_FILE)"

collector-stop:
	@if [ -f ivitals.pid ]; then kill -INT $$(cat ivitals.pid) 2>/dev/null || true; rm -f ivitals.pid; fi
	@for i in $$(seq 1 40); do pgrep -f '^./target/release/ivitals$$' >/dev/null || break; sleep 0.25; done
	@pgrep -f '^./target/release/ivitals$$' >/dev/null && echo "collector still running" || echo "collector stopped"

# Python + pywinrm for Windows hosts (mode = "winrm"); passwords stay outside the repo.
winrm-install:
	uv venv .winrm-venv
	uv pip install --python .winrm-venv/bin/python pywinrm impacket
