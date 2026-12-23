import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchesCompileFile, matchesCompileInvocation } from '../compileLogFiles';

test('file queries match literal names and path segments, with exact absolute paths', () => {
    const source = '/home/maker/src/ctrl[1].cpp';
    for (const query of ['ctrl[1].cpp', 'src/ctrl[1].cpp', './src\\ctrl[1].cpp', source]) {
        assert.ok(matchesCompileFile(source, query), query);
    }
    for (const query of ['trl[1].cpp', 'rc/ctrl[1].cpp', 'ctrl1.cpp', '*.cpp', 'CTRL[1].cpp', '/src/ctrl[1].cpp']) {
        assert.ok(!matchesCompileFile(source, query), query);
    }
    const win = 'C:\\Arduino Projects\\src\\Sensor.cpp';
    assert.ok(matchesCompileFile(win, 'src/sensor.CPP'));
    assert.ok(matchesCompileFile(win, 'c:/arduino projects/src/sensor.cpp'));
    assert.ok(!matchesCompileFile(win, 'D:\\Arduino Projects\\src\\Sensor.cpp'));
    assert.ok(matchesCompileFile('\\\\share\\Build\\src\\Sensor.cpp', '//share/build/src/sensor.cpp'));
});

test('sketch names also identify the generated Arduino translation unit', () => {
    assert.ok(matchesCompileFile('/build/sketch/Test.ino.cpp', 'Test.ino.cpp'));
    assert.ok(matchesCompileFile('/build/sketch/Test.ino.cpp', 'Test.ino'));
    assert.ok(!matchesCompileFile('/build/sketch/OtherTest.ino.cpp', 'Test.ino'));
    assert.ok(!matchesCompileFile('/build/sketch/Test.ino.cpp.o', 'Test.ino'));
    assert.ok(!matchesCompileFile('/build/sketch/Test.cpp', 'Test'));
});

test('invocation matching recognizes quoted ESP32 flags, tool paths and generated sketches', () => {
    const command = '"C:\\Program Files\\bin\\xtensa-esp32-elf-g++.exe" "-MMD" "-c" "@C:\\tools\\flags" ' +
        '"-DARDUINO_BOARD=\\"ESP32 DEV\\"" -I"C:\\Arduino Data\\include" ' +
        '"C:\\My Sketch\\build\\sketch\\Test.ino.cpp" -o "C:\\My Sketch\\build\\sketch\\Test.ino.cpp.o"';
    assert.ok(matchesCompileInvocation(command, 'Test.ino'));
    assert.ok(matchesCompileInvocation(command, 'C:/My Sketch/build/sketch/Test.ino.cpp'));
    assert.ok(matchesCompileInvocation(command.replace(/"/g, ''), 'test.ino.cpp'));
    assert.ok(!matchesCompileInvocation(command, 'Test.ino.cpp.o'));
    assert.ok(!matchesCompileInvocation(command, 'flags'));
    assert.ok(!matchesCompileInvocation(command, 'include'));
});

test('invocation matching handles source paths with spaces, mixed flag order, and long commands', () => {
    assert.ok(matchesCompileInvocation("'/tools/Arduino IDE/bin/avr-gcc' -c 'src/clock timer.c' -o clock.o", 'clock timer.c'));
    assert.ok(matchesCompileInvocation('arm-none-eabi-g++ -c src/clock\\ timer.cpp -o clock.o', 'src/clock timer.cpp'));
    assert.ok(matchesCompileInvocation('clang++-17 /lib/clock.C -MD -c -o clock.o', '/lib/clock.C'));
    const longCommand = 'riscv32-esp-elf-g++ -MMD -c ' + '-I"/path with spaces" '.repeat(5000) + '/sketch/src/clock.cpp -o clock.o';
    assert.ok(matchesCompileInvocation(longCommand, 'src/clock.cpp'));
});

test('invocation requests exclude preprocessing, linking, output paths, unrelated arguments and messages', () => {
    for (const command of [
        'avr-g++ -c -E -CC /sketch/clock.cpp -o nul',
        'clang++ -c clock.cpp -fsyntax-only',
        'gcc -M clock.cpp -c',
        'g++ -c -S clock.cpp',
        'g++ clock.cpp -o firmware.elf',
        'g++ -c other.cpp -o /build/clock.cpp',
        'g++ -c @/build/clock.cpp -MF /build/clock.cpp other.cpp',
        'g++ -include /src/clock.cpp -c other.cpp',
        'g++ -c -D"NAME=/src/clock.cpp" -I "/src/clock.cpp" other.cpp',
        'g++ -c /sketch/tickclock.cpp -o /sketch/clock.cpp.o',
        'avr-g++: error: -c clock.cpp',
        'clock.cpp:8:3: warning: g++ -c clock.cpp',
        'Running g++ -c /src/clock.cpp',
        'echo -c /src/clock.cpp',
    ]) {
        assert.ok(!matchesCompileInvocation(command, 'clock.cpp'), command);
    }
});
