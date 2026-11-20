.PHONY: format test

format:
	npx --yes prettier --write "src/**/*.ts" "test/**/*.ts"

test:
	node --experimental-strip-types --test test/*.test.ts
