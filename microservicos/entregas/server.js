const crypto = require("crypto");
const express = require("express");
const axios = require("axios");
const mongoose = require("mongoose");
const connectDB = require("./db");

const app = express();

const PORT = process.env.PORT || 3004;

const PEDIDOS_URL = process.env.PEDIDOS_URL || "http://localhost:3002";

app.use(express.json());

connectDB();

const STATUS = ["PREPARANDO", "ENVIADO", "EM_TRANSITO", "ENTREGUE", "CANCELADO"];

// Transições permitidas a partir de cada status.
// ENTREGUE e CANCELADO são estados finais.
const TRANSICOES = {
  PREPARANDO: ["ENVIADO", "CANCELADO"],
  ENVIADO: ["EM_TRANSITO", "CANCELADO"],
  EM_TRANSITO: ["ENTREGUE", "CANCELADO"],
  ENTREGUE: [],
  CANCELADO: [],
};

const entregaSchema = new mongoose.Schema(
  {
    pedido_id: { type: String, required: true },
    endereco: { type: String, required: true },
    status: { type: String, enum: STATUS, default: "PREPARANDO" },
    codigo_rastreio: { type: String, required: true, unique: true },
    historico: [
      {
        _id: false,
        status: { type: String, enum: STATUS },
        data: { type: Date, default: Date.now },
      },
    ],
  },
  { timestamps: { createdAt: "criado_em", updatedAt: "atualizado_em" } },
);

const Entrega = mongoose.model("Entrega", entregaSchema);

// Gera um código de rastreio como "ENT8F3A1C9B2E" (ENT + 10 caracteres hexadecimais)
function gerarCodigoRastreio() {
  return "ENT" + crypto.randomBytes(5).toString("hex").toUpperCase();
}

// Listar entregas (filtros opcionais: ?status=ENVIADO&pedido_id=...)
app.get("/entregas", async (req, res) => {
  const filtro = {};

  if (req.query.status) {
    filtro.status = String(req.query.status).toUpperCase();
  }

  if (req.query.pedido_id) {
    filtro.pedido_id = String(req.query.pedido_id);
  }

  try {
    const resultado = await Entrega.find(filtro).sort({ criado_em: 1 });

    res.json(resultado);
  } catch (erro) {
    res.status(500).json({
      erro: "Erro ao buscar entregas",
    });
  }
});

// Consultar a entrega associada a um pedido
// (se houver mais de uma, por exemplo após um cancelamento, retorna a mais recente)
app.get("/entregas/pedido/:pedido_id", async (req, res) => {
  try {
    const entrega = await Entrega.findOne({
      pedido_id: req.params.pedido_id,
    }).sort({ criado_em: -1 });

    if (!entrega) {
      return res.status(404).json({
        erro: "Nenhuma entrega encontrada para este pedido",
      });
    }

    res.json(entrega);
  } catch (erro) {
    res.status(500).json({
      erro: "Erro ao buscar entrega do pedido",
    });
  }
});

// Consultar entrega por ID
app.get("/entregas/:id", async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return res.status(404).json({
      erro: "Entrega não encontrada",
    });
  }

  try {
    const entrega = await Entrega.findById(req.params.id);

    if (!entrega) {
      return res.status(404).json({
        erro: "Entrega não encontrada",
      });
    }

    res.json(entrega);
  } catch (erro) {
    res.status(500).json({
      erro: "Erro ao buscar entrega",
    });
  }
});

// Cadastrar entrega (o pedido precisa existir no serviço de Pedidos)
app.post("/entregas", async (req, res) => {
  const { pedido_id, endereco } = req.body || {};

  if (!pedido_id || !endereco) {
    return res.status(400).json({
      erro: "pedido_id e endereco são obrigatórios",
    });
  }

  try {
    await axios.get(`${PEDIDOS_URL}/pedidos/${pedido_id}`, {
      timeout: 3000,
    });
  } catch (erro) {
    if (erro.response?.status === 404) {
      return res.status(400).json({
        erro: "Pedido não encontrado",
      });
    }

    if (erro.response) {
      return res.status(502).json({
        erro: "Erro ao consultar o serviço de Pedidos",
      });
    }

    return res.status(503).json({
      erro: "Serviço de Pedidos indisponível",
    });
  }

  try {
    // Um pedido só pode ter uma entrega ativa (não cancelada)
    const existente = await Entrega.findOne({
      pedido_id: String(pedido_id),
      status: { $ne: "CANCELADO" },
    });

    if (existente) {
      return res.status(409).json({
        erro: "Já existe uma entrega ativa para este pedido",
        entrega_id: existente._id,
      });
    }

    // Tenta de novo caso o código de rastreio gerado já exista (muito improvável)
    for (let tentativa = 1; tentativa <= 3; tentativa++) {
      try {
        const entrega = await Entrega.create({
          pedido_id: String(pedido_id),
          endereco,
          status: "PREPARANDO",
          codigo_rastreio: gerarCodigoRastreio(),
          historico: [{ status: "PREPARANDO" }],
        });

        return res.status(201).json(entrega);
      } catch (erro) {
        const codigoDuplicado =
          erro.code === 11000 && erro.keyPattern?.codigo_rastreio;

        if (!codigoDuplicado || tentativa === 3) {
          throw erro;
        }
      }
    }
  } catch (erro) {
    res.status(500).json({
      erro: "Erro ao criar entrega",
    });
  }
});

// Atualizar status da entrega (PUT, como pede a atividade; PATCH também é aceito)
async function atualizarStatus(req, res) {
  const novoStatus = String(req.body?.status || "").toUpperCase();

  if (!STATUS.includes(novoStatus)) {
    return res.status(400).json({
      erro: `status inválido. Valores aceitos: ${STATUS.join(", ")}`,
    });
  }

  if (!mongoose.isValidObjectId(req.params.id)) {
    return res.status(404).json({
      erro: "Entrega não encontrada",
    });
  }

  try {
    const entrega = await Entrega.findById(req.params.id);

    if (!entrega) {
      return res.status(404).json({
        erro: "Entrega não encontrada",
      });
    }

    if (!TRANSICOES[entrega.status].includes(novoStatus)) {
      return res.status(422).json({
        erro: `Não é possível alterar o status de ${entrega.status} para ${novoStatus}`,
        permitidos: TRANSICOES[entrega.status],
      });
    }

    entrega.status = novoStatus;
    entrega.historico.push({ status: novoStatus });

    // Entregas antigas, criadas antes do campo existir, recebem um código agora
    if (!entrega.codigo_rastreio) {
      entrega.codigo_rastreio = gerarCodigoRastreio();
    }

    await entrega.save();

    res.json(entrega);
  } catch (erro) {
    res.status(500).json({
      erro: "Erro ao atualizar status da entrega",
    });
  }
}

app.put("/entregas/:id/status", atualizarStatus);
app.patch("/entregas/:id/status", atualizarStatus);

app.listen(PORT, () => {
  console.log(`Entregas rodando na porta ${PORT}`);
});
