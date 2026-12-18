import { createNode, listFiles } from '../shared/files.js'
import { findDemoProject } from './db.js'
import type { SyncHub } from './sync.js'
import type { AppDb } from './db.js'

const README = `# Starter

This project is seeded so you can try SyncForge immediately.

- \`src/utils.py\` defines \`greet\` and \`add\` — ask the AI about them with another file open.
- Run any hello file with Ctrl+Enter.
- Invite a second account and edit together.
`

const UTILS = `def greet(name: str) -> str:
    """Return a friendly greeting for a classmate."""
    return f"Hello, {name}! Welcome to SyncForge."

def add(a: int, b: int) -> int:
    """Add two integers and return the sum."""
    return a + b
`

const MAIN_PY = `from utils import greet

print(greet("world"))
`

export function seedStarter(db: AppDb, hub: SyncHub) {
  const project = findDemoProject(db)
  if (!project) return null
  const room = hub.getRoom(project.id)
  if (listFiles(room.doc).length > 0) return project
  const origin = { userId: project.created_by, server: true }
  const src = createNode(room.doc, { name: 'src', parentId: null, type: 'folder' }, origin)
  createNode(room.doc, { name: 'README.md', parentId: null, type: 'file', content: README }, origin)
  createNode(room.doc, { name: 'utils.py', parentId: src, type: 'file', content: UTILS }, origin)
  createNode(room.doc, { name: 'main.py', parentId: src, type: 'file', content: MAIN_PY }, origin)
  createNode(room.doc, { name: 'hello.py', parentId: src, type: 'file', content: 'print("hello")\n' }, origin)
  createNode(room.doc, { name: 'hello.js', parentId: src, type: 'file', content: 'console.log("hello")\n' }, origin)
  createNode(room.doc, { name: 'hello.ts', parentId: src, type: 'file', content: 'const message: string = "hello"\nconsole.log(message)\n' }, origin)
  createNode(
    room.doc,
    {
      name: 'Main.java',
      parentId: src,
      type: 'file',
      content: 'public class Main { public static void main(String[] args) { System.out.println("hello"); } }\n',
    },
    origin,
  )
  createNode(
    room.doc,
    {
      name: 'hello.cpp',
      parentId: src,
      type: 'file',
      content: '#include <iostream>\nint main(){ std::cout << "hello\\n"; }\n',
    },
    origin,
  )
  createNode(
    room.doc,
    {
      name: 'hello.go',
      parentId: src,
      type: 'file',
      content: 'package main\nimport "fmt"\nfunc main(){ fmt.Println("hello") }\n',
    },
    origin,
  )
  hub.reindexNow(project.id)
  return project
}
