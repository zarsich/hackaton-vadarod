"""Read the supplied DOCX fixtures locally, writing only JSON to the parent process."""
import json
import re
import sys
import zipfile
from pathlib import Path
from xml.etree import ElementTree as ET

NS = {"w": "http://schemas.openxmlformats.org/wordprocessingml/2006/main"}
DECODER = json.JSONDecoder()


def read_document(path):
    with zipfile.ZipFile(path) as archive:
        return ET.fromstring(archive.read("word/document.xml"))


def text(node):
    return "".join(part.text or "" for part in node.findall(".//w:t", NS)).strip()


def json_blocks(path):
    contents = "\n".join(map(text, read_document(path).findall(".//w:p", NS)))
    contents = contents.replace("\u00a0", " ").replace("\ufeff", "")
    end = 0
    for candidate in re.finditer(r"(?m)^[ \t]*([\[{])", contents):
        start = candidate.start(1)
        if start < end:
            continue
        try:
            value, length = DECODER.raw_decode(contents[start:])
        except ValueError:
            continue
        end = start + length
        yield value


def rows(path, key):
    for block in json_blocks(path):
        if isinstance(block, list):
            return block
        if isinstance(block, dict) and isinstance(block.get(key), list):
            return block[key]
    raise ValueError(f"No {key} collection in input")


def load(directory):
    profiles = [
        {field: item[field] for field in ("id", "accounts")}
        for item in json_blocks(directory / "Клиенты" / "Клиенты список.docx")
        if isinstance(item, dict) and "accounts" in item
    ]
    balances = []
    table = read_document(directory / "Баланс" / "Балансы счетов.docx").findall(".//w:tr", NS)
    for row in table[1:]:
        client_id, account, amount = map(text, row.findall("./w:tc", NS))
        value = re.sub(r"\s+", "", amount).replace(",", ".")
        if not re.fullmatch(r"-?\d+(?:\.\d{1,2})?", value):
            raise ValueError("Invalid balance fixture")
        balances.append({"clientId": int(client_id), "accountNumber": account, "balance": value})
    documents = {}
    for path in sorted((directory / "Документы").glob("Документы клиента *.docx")):
        client_id = int(path.stem.rsplit(" ", 1)[-1])
        documents[client_id] = rows(path, "documents")
    counterparties = rows(directory / "Контрагенты" / "Контрагенты список.docx", "counterparties")
    if not profiles or not balances or not documents or not counterparties:
        raise ValueError("Bank fixture collection is empty")
    return {"profiles": profiles, "balances": balances, "documents": documents, "counterparties": counterparties}


if __name__ == "__main__":
    try:
        print(json.dumps(load(Path(sys.argv[1])), ensure_ascii=False))
    except (OSError, KeyError, ValueError, zipfile.BadZipFile, ET.ParseError):
        sys.exit("Не удалось загрузить банковские DOCX. Проверьте комплект файлов в каталоге «Хакатон».")
