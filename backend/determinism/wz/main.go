// Runs one exported function with wazero and prints "status value". Test code only.
// Usage: wz compiler|interpreter module.wasm function [integer args...]
package main

import (
	"context"
	"fmt"
	"os"
	"strconv"
	"strings"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
)

func must(err error) {
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(2)
	}
}

func main() {
	ctx := context.Background()
	var cfg wazero.RuntimeConfig
	switch os.Args[1] {
	case "compiler":
		cfg = wazero.NewRuntimeConfigCompiler()
	case "interpreter":
		cfg = wazero.NewRuntimeConfigInterpreter()
	default:
		must(fmt.Errorf("unknown engine %q", os.Args[1]))
	}
	r := wazero.NewRuntimeWithConfig(ctx, cfg.WithCoreFeatures(api.CoreFeaturesV1))
	defer r.Close(ctx)
	code, err := os.ReadFile(os.Args[2])
	must(err)
	mod, err := r.Instantiate(ctx, code)
	must(err)
	fn := mod.ExportedFunction(os.Args[3])
	var args []uint64
	for _, a := range os.Args[4:] {
		n, err := strconv.ParseInt(a, 10, 64)
		must(err)
		args = append(args, uint64(n))
	}
	res, err := fn.Call(ctx, args...)
	if err != nil {
		// First line only: the rest is a stack trace.
		fmt.Println("error", strings.SplitN(err.Error(), "\n", 2)[0])
		return
	}
	switch {
	case len(res) == 0:
		fmt.Println("ok")
	case fn.Definition().ResultTypes()[0] == api.ValueTypeI32:
		fmt.Println("ok", int32(res[0]))
	default:
		fmt.Println("ok", int64(res[0]))
	}
}
