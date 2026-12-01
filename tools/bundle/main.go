// Command bundle compiles one package's entry (src/entry-<version>.ts) into
// one IIFE script with the same esbuild settings Ether's own compiler uses.
// Each package ships its own bundle, embedding its own manifest and schema.
//
//	go run . <plugin repo root> <entry, relative to the root> <output file>
package main

import (
	"fmt"
	"os"
	"path/filepath"

	"github.com/evanw/esbuild/pkg/api"
)

func main() {
	if len(os.Args) != 4 {
		fmt.Fprintln(os.Stderr, "usage: bundle <repo root> <entry> <output file>")
		os.Exit(2)
	}
	root, err := filepath.Abs(os.Args[1])
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	out, err := filepath.Abs(os.Args[3])
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	res := api.Build(api.BuildOptions{
		AbsWorkingDir: root,
		EntryPoints:   []string{os.Args[2]},
		Bundle:        true,
		Format:        api.FormatIIFE,
		GlobalName:    "__plugin",
		Platform:      api.PlatformNeutral,
		Target:        api.ES2020,
		Outfile:       out,
		Write:         true,
		LogLevel:      api.LogLevelWarning,
		LegalComments: api.LegalCommentsNone,
	})
	if len(res.Errors) > 0 {
		fmt.Fprintln(os.Stderr, "bundle failed")
		os.Exit(1)
	}
}
