import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import globals from 'globals';

export default [
    {
        ignores: ['node_modules/**'],
    },
    js.configs.recommended,
    prettier,
    {
        files: ['**/*.js'],
        languageOptions: {
            ecmaVersion: 2025,
            sourceType: 'module',
            globals: {
                ...globals.node,
            },
        },
        rules: {
            'no-unused-vars': ['error', {argsIgnorePattern: '^_'}],
            // No failure is dropped unseen: a handler takes the error and uses it (no-unused-vars
            // sees to the using, except for an argument named _…, hence the last selector). Where
            // dropping it is right, the line says why:
            //   // eslint-disable-next-line no-restricted-syntax -- expected: <the reason>
            'no-restricted-syntax': [
                'error',
                {
                    selector: 'CatchClause[param=null]',
                    message: 'A catch takes the error and uses it; a failure is not dropped unseen.',
                },
                {
                    selector: "CallExpression[callee.property.name='catch'] > :function[params.length=0]",
                    message: 'A .catch() handler takes the error and uses it; a failure is not dropped unseen.',
                },
                {
                    selector: "CallExpression[callee.property.name='catch'] > :function > Identifier.params[name=/^_/]",
                    message: 'An error named _… is still a dropped error; use it.',
                },
            ],
        },
    },
];
